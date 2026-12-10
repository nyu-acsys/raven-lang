/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as path from 'path';
import { execFile } from 'child_process';
import { VerificationTracker, VerificationUpdate, verificationPresentation } from './verificationStatus';
import { workspace, ExtensionContext } from 'vscode';
import * as vscode from 'vscode';
import { State } from 'vscode-languageclient';

import {
	LanguageClient,
	LanguageClientOptions,
	ServerOptions,
	TransportKind
} from 'vscode-languageclient/node';

import {
	RavenBinary,
	bundledZ3Version,
	checkForUpdates,
	managedVersions,
	normalizeVersion,
	pinnedVersion,
	pruneManagedInstalls,
	readManifest,
	readVersion,
	resolveRavenBinary,
	spawnEnv,
	updateChannel
} from './ravenBinary';
import { Release, fetchRelease, incompatibilityReason, installRelease, isNewer } from './ravenUpdate';
import { LineMessages, gutterMarkers } from './gutter';
import { registerInheritedContracts } from './inheritedContracts';
import { registerProgressDiagnostics } from './progressDiagnostics';
import { DependencyWatchers, DependencyUpdate } from './dependencyWatchers';

let client: LanguageClient;
let verificationStatusBarItem: vscode.StatusBarItem;
const verificationStates = new VerificationTracker();

/** The message of an error caught from code that may throw anything. */
function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function getActiveRavenEditor(): vscode.TextEditor | undefined {
	const editor = vscode.window.activeTextEditor;
	return editor && editor.document.languageId === 'raven' && editor.document.uri.scheme === 'file' ? editor : undefined;
}

function updateStatusBar(editor: vscode.TextEditor | undefined) {
	if (!editor) {
		verificationStatusBarItem.hide();
		return;
	}
	const { state, message, focus } = verificationStates.get(editor.document.uri.toString(), editor.document.version);
	const presentation = verificationPresentation[state];
	verificationStatusBarItem.text = focus ? `${presentation.text} (${focus} only)` : presentation.text;
	verificationStatusBarItem.color = new vscode.ThemeColor(presentation.color);
	verificationStatusBarItem.tooltip = message ?? presentation.tooltip;
	verificationStatusBarItem.show();
}

function invalidateVerificationStates(): void {
	for (const document of vscode.workspace.textDocuments) {
		verificationStates.invalidate(document.uri.toString(), document.version);
	}
	updateStatusBar(getActiveRavenEditor());
}

function verificationUnavailable(message: string): void {
	for (const document of vscode.workspace.textDocuments) {
		if (document.languageId === 'raven' && document.uri.scheme === 'file') {
			verificationStates.unavailable(document.uri.toString(), document.version, message);
		}
	}
	updateStatusBar(getActiveRavenEditor());
}

// Scheme for Raven's own library sources. Those are embedded in the verifier rather
// than being files on disk, so a diagnostic pointing into one has nothing to open. The
// provider below serves their text straight from the binary that produced the
// diagnostic, so what you read is always what was actually verified.
//
// Serving them under a scheme of their own, rather than writing copies somewhere and
// opening those as files, buys two things for free. A document backed by a content
// provider is read-only, so no editable copy can drift from what the verifier uses. And
// the language client's documentSelector matches `scheme: 'file'` only, so these are
// never sent to the server and never verified -- which matters, because a library
// source does not check on its own: they are verified as a set, each referring to
// declarations in the others. Syntax highlighting is unaffected, since that follows the
// `.rav` extension in the path rather than the scheme.
export const LIBRARY_SCHEME = 'raven-stdlib';

/**
 * The verifier currently in use. Resolved by `ravenBinary.ts`, and re-resolved whenever
 * something that feeds into that decision changes -- a setting, or a verifier we just
 * installed. Everything that spawns Raven reads it from here, so the library sources on
 * screen always come from the same binary that produced the diagnostic pointing at them.
 */
let currentBinary: RavenBinary;

class LibrarySourceProvider implements vscode.TextDocumentContentProvider {
	private readonly changes = new vscode.EventEmitter<vscode.Uri>();
	readonly onDidChange = this.changes.event;

	/** A different verifier means different library text; reload what is open. */
	invalidate(): void {
		for (const doc of vscode.workspace.textDocuments) {
			if (doc.uri.scheme === LIBRARY_SCHEME) this.changes.fire(doc.uri);
		}
	}

	provideTextDocumentContent(uri: vscode.Uri): Thenable<string> {
		// The path carries the source's name exactly as the verifier reports it, e.g.
		// `lib/library/resource_algebra.rav`.
		const name = uri.path.replace(/^\/+/, '');
		return new Promise<string>((resolve) => {
			execFile(
				currentBinary.executable,
				['--shh', '--print-library-source', name],
				{ env: spawnEnv(currentBinary) },
				(err, stdout) => {
					resolve(err
						? `// Could not load the Raven library source '${name}'.\n// ${err.message}`
						: stdout);
				});
		});
	}
}

/* --- Gutter markers -------------------------------------------------------------------
 *
 * VS Code puts nothing in the gutter for diagnostics: an error is a squiggle plus a tick
 * on the overview ruler, both of which need the offending line to be on screen (or the
 * Problems panel to be open) to be noticed. A marker in the glyph margin makes a file
 * scannable -- and it matters most for related locations, whose blue underline is
 * deliberately quiet and easy to miss.
 *
 * The icon has to be an image, and VS Code does not tint one with a ThemeColor, so the
 * colour is baked in and picked per theme kind. Colours and shapes distinguish errors,
 * warnings and related locations.
 */

let errorGutter: vscode.TextEditorDecorationType;
let warningGutter: vscode.TextEditorDecorationType;
let relatedGutter: vscode.TextEditorDecorationType;

function createGutterDecorations(context: ExtensionContext): void {
	const iconPath = (name: string) =>
		vscode.Uri.file(context.asAbsolutePath(path.join('images', 'gutter', `${name}.svg`)));
	const decoration = (name: string) => vscode.window.createTextEditorDecorationType({
		light: { gutterIconPath: iconPath(`${name}-light`) },
		dark: { gutterIconPath: iconPath(`${name}-dark`) },
		gutterIconSize: 'contain'
	});
	errorGutter = decoration('error');
	warningGutter = decoration('warning');
	relatedGutter = decoration('related');
	context.subscriptions.push(errorGutter, warningGutter, relatedGutter);
}

function showGutterIcons(resource: vscode.Uri): boolean {
	return workspace.getConfiguration('ravenServer', resource).get<boolean>('showGutterIcons', true);
}

/**
 * Put a marker on every line a Raven diagnostic starts at. Only the starting line: a
 * diagnostic spanning a whole procedure body would otherwise stripe the gutter down its
 * entire length, which says nothing a single marker does not.
 */
function refreshGutterIcons(editor: vscode.TextEditor): void {
	if (editor.document.languageId !== 'raven') return;

	if (!showGutterIcons(editor.document.uri)) {
		editor.setDecorations(errorGutter, []);
		editor.setDecorations(warningGutter, []);
		editor.setDecorations(relatedGutter, []);
		return;
	}

	// Several diagnostics regularly share a line, so a marker's hover carries all of
	// their messages -- the quickest way to read a related location without hunting for
	// the underlined span it belongs to.
	const { errors, warnings, related } = gutterMarkers(vscode.languages.getDiagnostics(editor.document.uri));
	const decorationsFor = (lines: LineMessages) =>
		[...lines.entries()].map(([line, messages]) => ({
			range: new vscode.Range(line, 0, line, 0),
			hoverMessage: new vscode.MarkdownString(messages.join('\n\n'))
		}));

	editor.setDecorations(errorGutter, decorationsFor(errors));
	editor.setDecorations(warningGutter, decorationsFor(warnings));
	editor.setDecorations(relatedGutter, decorationsFor(related));
}

function refreshAllGutterIcons(): void {
	for (const editor of vscode.window.visibleTextEditors) {
		refreshGutterIcons(editor);
	}
}

/** Describe the verifier in use, for the status command and the log. */
async function describeBinary(binary: RavenBinary): Promise<string> {
	const manifest = await readManifest(binary);
	const version = manifest?.version ?? await readVersion(binary) ?? 'unknown version';
	const where = {
		configured: 'from `ravenServer.executablePath`',
		managed: 'downloaded by this extension',
		bundled: 'bundled with this extension',
		path: 'found on PATH'
	}[binary.source];
	return `Raven ${version} (${where}): ${binary.executable}`;
}

/** The version of the verifier in use, or undefined if it cannot say. */
async function currentVersion(binary: RavenBinary): Promise<string | undefined> {
	if (binary.version) return binary.version;
	const manifest = await readManifest(binary);
	return manifest?.version ?? await readVersion(binary);
}

const LAST_CHECK_KEY = 'raven.lastUpdateCheck';
const SKIPPED_VERSION_KEY = 'raven.skippedVersion';
const WARNED_VERSION_KEY = 'raven.warnedIncompatibleVersion';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Look for a newer verifier and offer to install it.
 *
 * `explicit` distinguishes the user asking from the once-a-day check on startup. An
 * automatic check stays quiet unless it has something to offer -- it must never block
 * activation, nag about a version already declined, or report that the network is down.
 * An explicit one always says what it found.
 */
async function checkForUpdate(context: ExtensionContext, explicit: boolean): Promise<void> {
	const channel = updateChannel();
	if (channel === 'bundled') {
		if (explicit) {
			const choice = await vscode.window.showInformationMessage(
				'Raven is set to use only the verifier bundled with this extension (`ravenServer.updateChannel` is `bundled`).',
				'Enable Updates');
			if (choice === 'Enable Updates') {
				await workspace.getConfiguration('ravenServer')
					.update('updateChannel', 'stable', vscode.ConfigurationTarget.Global);
			}
		}
		return;
	}

	const pinned = channel === 'tag' ? pinnedVersion() : '';
	if (channel === 'tag' && !pinned) {
		if (explicit) {
			vscode.window.showWarningMessage(
				'`ravenServer.updateChannel` is `tag`, but `ravenServer.ravenVersion` is empty. Set it to a Raven release tag, e.g. `v1.2.0`.');
		}
		return;
	}

	if (!explicit) {
		const last = context.globalState.get<number>(LAST_CHECK_KEY, 0);
		if (Date.now() - last < CHECK_INTERVAL_MS) return;
		await context.globalState.update(LAST_CHECK_KEY, Date.now());
	}

	let release;
	try {
		release = await fetchRelease(pinned ? `v${pinned}` : undefined);
	} catch (err) {
		// Offline, rate-limited, or GitHub is having a day. None of that is worth
		// interrupting someone who did not ask.
		client?.outputChannel.appendLine(`Raven update check failed: ${errorMessage(err)}`);
		if (explicit) {
			vscode.window.showWarningMessage(`Could not check for Raven updates: ${errorMessage(err)}`);
		}
		return;
	}

	if (!release) {
		if (explicit) {
			vscode.window.showInformationMessage(
				pinned
					? `Raven ${pinned} does not publish the release manifest this extension needs to install it automatically.`
					: 'The latest Raven release does not publish the release manifest this extension needs to install it automatically.');
		}
		return;
	}

	const incompatible = incompatibilityReason(release.manifest, await bundledZ3Version(currentBinary));
	if (incompatible) {
		// Worth saying even when unasked: the user is on an extension that has stopped
		// being able to follow Raven, and nothing will change until they update it. But
		// only once per release -- the situation persists until the extension is
		// updated, and a warning every morning until then would be noise.
		const alreadyWarned = context.globalState.get<string>(WARNED_VERSION_KEY) === release.manifest.version;
		if (explicit || !alreadyWarned) {
			await context.globalState.update(WARNED_VERSION_KEY, release.manifest.version);
			vscode.window.showWarningMessage(incompatible);
		}
		return;
	}

	const installed = await currentVersion(currentBinary);
	const available = release.manifest.version;

	// On the `tag` channel the pinned release is what the user asked for, newer or not:
	// pinning to an older Raven to reproduce something is a legitimate thing to want.
	// Everywhere else, only move forwards.
	const wanted = pinned
		? !managedVersions(context).includes(normalizeVersion(available))
		: isNewer(available, installed);
	if (!wanted) {
		if (explicit) {
			vscode.window.showInformationMessage(`Raven ${installed ?? available} is up to date.`);
		}
		return;
	}

	if (!explicit && context.globalState.get<string>(SKIPPED_VERSION_KEY) === available) {
		return;
	}

	if (pinned) {
		const install = 'Install';
		const choice = await vscode.window.showInformationMessage(
			`Raven ${available} is pinned by \`ravenServer.ravenVersion\` but is not installed.`,
			install);
		if (choice !== install) return;
	} else {
		const update = 'Update';
		const skip = 'Skip This Version';
		const never = 'Never Check';
		const choice = await vscode.window.showInformationMessage(
			`Raven ${available} is available${installed ? ` (you have ${installed})` : ''}.`,
			update, skip, never);
		if (choice === skip) {
			await context.globalState.update(SKIPPED_VERSION_KEY, available);
			return;
		}
		if (choice === never) {
			await workspace.getConfiguration('ravenServer')
				.update('checkForUpdates', false, vscode.ConfigurationTarget.Global);
			return;
		}
		if (choice !== update) return;
	}

	await performUpdate(context, release);
}

async function performUpdate(context: ExtensionContext, release: Release): Promise<void> {
	try {
		await vscode.window.withProgress({
			location: vscode.ProgressLocation.Notification,
			title: `Installing Raven ${release.manifest.version}`,
			cancellable: true
		}, async (progress, token) => {
			let reported = 0;
			await installRelease(context, release, (fraction, message) => {
				progress.report({ increment: Math.max(0, (fraction - reported) * 100), message });
				reported = fraction;
			}, token);
		});
	} catch (err) {
		vscode.window.showErrorMessage(`Installing Raven ${release.manifest.version} failed: ${errorMessage(err)}`);
		return;
	}

	const version = release.manifest.version;
	await context.globalState.update(SKIPPED_VERSION_KEY, undefined);
	// The previous version is kept as well, so a bad release can be backed out of by
	// deleting the new directory rather than reinstalling from scratch.
	pruneManagedInstalls(context, [version]);
	refreshBinary(context);
	vscode.window.showInformationMessage(`Raven ${version} is now in use.`);
}

/** Providers that hold onto the resolved binary and must be told when it changes. */
let librarySources: LibrarySourceProvider;

/**
 * Tells the server which verifier to run, including its `lsp_protocol` -- needed so the
 * server can tell whether it is safe to pass a flag like `--extension auto` that not
 * every raven understands (see `RavenExecutable.lspProtocol` in server.ts). Reading the
 * manifest is a spawn, so this is async and callers fire it off without blocking on it;
 * until it resolves (or for a raven too old to answer `--manifest`), the server treats
 * the protocol as unknown and stays on the conservative, flag-free behavior.
 */
async function pushExecutable(binary: RavenBinary): Promise<void> {
	if (!client?.isRunning()) return;
	const manifest = await readManifest(binary);
	await client.sendNotification('raven/executable', {
		executable: binary.executable,
		z3Dir: binary.z3Dir,
		lspProtocol: manifest?.lsp_protocol
	}).catch(() => { /* the server will get it at the next start */ });
}

/**
 * Re-resolve which verifier to use and tell the server. Cheap enough to call on any
 * event that could plausibly change the answer.
 */
function refreshBinary(context: ExtensionContext): void {
	const previous = currentBinary?.executable;
	currentBinary = resolveRavenBinary(context);
	if (currentBinary.executable === previous) return;

	librarySources?.invalidate();
	invalidateVerificationStates();
	pushExecutable(currentBinary);
	client?.outputChannel.appendLine(`Using Raven at ${currentBinary.executable} (${currentBinary.source})`);
}

export function activate(context: ExtensionContext) {
	// The server is implemented in node
	const serverModule = context.asAbsolutePath(
		path.join('server', 'out', 'server.js')
	);

	// Populated only in platform-specific packages that bundle raven/z3;
	// absent (and harmless) when running from source or an unbundled build.
	const bundledBinDir = context.asAbsolutePath(path.join('bundled', 'bin'));

	currentBinary = resolveRavenBinary(context);

	librarySources = new LibrarySourceProvider();
	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(LIBRARY_SCHEME, librarySources));

	createGutterDecorations(context);
	// Decorations belong to an editor rather than to a document, so they have to be
	// reapplied whenever an editor appears -- opening a file, splitting, or coming back
	// to a tab that was closed.
	context.subscriptions.push(
		vscode.window.onDidChangeVisibleTextEditors(editors => editors.forEach(refreshGutterIcons)));

	if (process.platform === 'darwin') {
		// Marketplace downloads land with com.apple.quarantine set, which makes
		// Gatekeeper refuse to run the unsigned bundled binaries. Best-effort
		// strip; harmless if the dir doesn't exist or xattr isn't present.
		execFile('xattr', ['-dr', 'com.apple.quarantine', bundledBinDir], () => { /* ignore errors */ });
	}

	const debugOptions = { execArgv: ['--nolazy', '--inspect=6009'] };
	// If the extension is launched in debug mode then the debug server options are used
	// Otherwise the run options are used
	const serverOptions: ServerOptions = {
		run: { module: serverModule, transport: TransportKind.ipc },
		debug: {
			module: serverModule,
			transport: TransportKind.ipc,
			options: debugOptions
		}
	};

	// Options to control the language client
	const clientOptions: LanguageClientOptions = {
		// Register the server for plain text documents
		documentSelector: [{ scheme: 'file', language: 'raven' }],
		initializationOptions: {
			raven: {
				executable: currentBinary.executable,
				z3Dir: currentBinary.z3Dir
			},
			// Where Raven keeps the fingerprints of verified members (protocol 4).
			cacheDir: path.join(context.globalStorageUri.fsPath, 'verification-cache')
		}
	};

	// Create the language client and start the client.
	client = new LanguageClient(
		'ravenServer',
		'Raven LSP',
		serverOptions,
		clientOptions
	);

	const inheritedContracts = registerInheritedContracts(context, client);
	const progressDiagnostics = registerProgressDiagnostics(context, client);
	const changedFile = (uri: vscode.Uri, type: number) => {
		if (client.isRunning()) client.sendNotification('workspace/didChangeWatchedFiles', {
			changes: [{ uri: uri.toString(), type }]
		}).catch(error => client.outputChannel.appendLine(`Could not report file change: ${error}`));
	};
	const dependencies = new DependencyWatchers(changedFile);
	const workspaceFiles = workspace.createFileSystemWatcher('**/*.rav');
	const changedWorkspaceFile = (uri: vscode.Uri, type: number) => {
		if (!dependencies.has(uri)) changedFile(uri, type);
	};
	context.subscriptions.push(dependencies, workspaceFiles,
		workspaceFiles.onDidCreate(uri => changedWorkspaceFile(uri, 1)),
		workspaceFiles.onDidChange(uri => changedWorkspaceFile(uri, 2)),
		workspaceFiles.onDidDelete(uri => changedWorkspaceFile(uri, 3)),
		client.onNotification('raven/dependencies', (update: DependencyUpdate) => {
			const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === update.uri);
			if (document?.version === update.version) dependencies.update(update);
		}),
		client.onNotification('raven/verificationInvalidated', (update: { uri: string, version: number, runId: number }) => {
			inheritedContracts.onVerificationInvalidated(update);
			const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === update.uri);
			if (document?.version === update.version) {
				verificationStates.invalidate(update.uri, update.version, update.runId);
				updateStatusBar(getActiveRavenEditor());
			}
		}));

	verificationStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
	context.subscriptions.push(verificationStatusBarItem);
	context.subscriptions.push(client.onNotification('raven/verificationState', (update: VerificationUpdate) => {
		inheritedContracts.onVerificationState(update);
		progressDiagnostics.onVerificationState(update);
		const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === update.uri);
		if (document && verificationStates.update(update, document.version)) {
			updateStatusBar(getActiveRavenEditor());
		}
	}));
	context.subscriptions.push(client.onDidChangeState(({ newState }) => {
		if (newState === State.Starting) {
			dependencies.dispose();
			verificationStates.clear();
			updateStatusBar(getActiveRavenEditor());
		} else if (newState === State.Stopped) {
			verificationUnavailable('The Raven language server is not running.');
		}
	}));
	context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => updateStatusBar(getActiveRavenEditor())));
	context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
		if (document.languageId === 'raven' && contentChanges.length > 0) {
			verificationStates.invalidate(document.uri.toString(), document.version);
			updateStatusBar(getActiveRavenEditor());
		}
	}));
	context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(document => {
		dependencies.close(document.uri.toString());
		verificationStates.close(document.uri.toString());
		updateStatusBar(getActiveRavenEditor());
	}));

	context.subscriptions.push(vscode.languages.onDidChangeDiagnostics(e => {
		const changed = new Set(e.uris.map(uri => uri.toString()));
		for (const visible of vscode.window.visibleTextEditors) {
			if (changed.has(visible.document.uri.toString())) refreshGutterIcons(visible);
		}
	}));

	// Start the client. This will also launch the server
	client.start().then(() => {
		// Initial update
		updateStatusBar(getActiveRavenEditor());

		// Deliberately not awaited: `initializationOptions` already told the server which
		// executable to run, just not its `lsp_protocol` (reading the manifest needs a
		// spawn, which would delay the point at which the extension becomes usable). This
		// fills that in as soon as it's known, rather than waiting for the next binary change.
		pushExecutable(currentBinary);

		// Deliberately not awaited: a verifier update is never worth delaying the point
		// at which the extension becomes usable, and the check may have to wait on the
		// network. Whatever it finds is offered once it arrives.
		if (checkForUpdates()) {
			checkForUpdate(context, false).catch(err =>
				client.outputChannel.appendLine(`Raven update check failed: ${errorMessage(err)}`));
		}
	}).catch(error => verificationUnavailable(`Could not start the Raven language server: ${error.message}`));

	const verifyFile = (strict?: boolean) => {
		const editor = getActiveRavenEditor();
		if (!editor) return;

		verificationStates.invalidate(editor.document.uri.toString(), editor.document.version);
		updateStatusBar(editor);
		client.sendNotification('raven/verify', { uri: editor.document.uri.toString(), strict });
	};
	context.subscriptions.push(vscode.commands.registerCommand('raven.verify', () => verifyFile()));
	// "Verify this" focuses the document's checks on one member, module or named assertion;
	// "Verify all" ends the focus.
	const focus = (uri: string, name?: string) => {
		const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri);
		if (document) verificationStates.invalidate(uri, document.version);
		updateStatusBar(getActiveRavenEditor());
		client.sendNotification('raven/focus', { uri, name });
	};
	context.subscriptions.push(vscode.commands.registerCommand('raven.verifyThis',
		(uri: string, name: string) => focus(uri, name)));
	context.subscriptions.push(vscode.commands.registerCommand('raven.verifyAll', (uri?: string) => {
		const target = uri ?? getActiveRavenEditor()?.document.uri.toString();
		if (target) focus(target);
	}));
	context.subscriptions.push(vscode.commands.registerCommand('raven.verifyStrict', () => verifyFile(true)));

	context.subscriptions.push(vscode.commands.registerCommand('raven.selectBackend', async () => {
		const editor = getActiveRavenEditor();
		const config = workspace.getConfiguration('ravenServer', editor?.document.uri);
		const current = config.get<string>('backend', 'vcg');
		const backends = [
			{ label: 'vcg', description: 'Verification condition generation (default)' },
			{ label: 'symbolic', description: 'Symbolic execution of resource transfers (experimental)' }
		];
		const picked = await vscode.window.showQuickPick(
			backends.map(b => ({ ...b, picked: b.label === current, detail: b.label === current ? 'Current' : undefined })),
			{ placeHolder: 'The backend Raven verifies with' });
		if (!picked || picked.label === current) return;
		await config.update('backend', picked.label, workspace.workspaceFolders
			? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
	}));

	context.subscriptions.push(vscode.commands.registerCommand('raven.updateVerifier', () =>
		checkForUpdate(context, true)));

	context.subscriptions.push(vscode.commands.registerCommand('raven.showVerifierVersion', async () => {
		vscode.window.showInformationMessage(await describeBinary(currentBinary));
	}));

	context.subscriptions.push(vscode.commands.registerCommand('raven.useBundledVerifier', async () => {
		await workspace.getConfiguration('ravenServer')
			.update('updateChannel', 'bundled', vscode.ConfigurationTarget.Global);
		refreshBinary(context);
		vscode.window.showInformationMessage(await describeBinary(currentBinary));
	}));

	// Anything that feeds into which verifier we run.
	context.subscriptions.push(workspace.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration('ravenServer.executablePath')
			|| event.affectsConfiguration('ravenServer.updateChannel')
			|| event.affectsConfiguration('ravenServer.ravenVersion')) {
			refreshBinary(context);
		}
		if (event.affectsConfiguration('ravenServer.strict')
			|| event.affectsConfiguration('ravenServer.backend')) invalidateVerificationStates();
		if (event.affectsConfiguration('ravenServer.showGutterIcons')) {
			refreshAllGutterIcons();
		}
	}));

	// Diagnostics for a file already open at startup have usually arrived before the
	// listeners above are in place.
	refreshAllGutterIcons();
}

export function deactivate(): Thenable<void> | undefined {
	if (!client) {
		return undefined;
	}
	return client.stop();
}
