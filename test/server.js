'use strict';

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { waitFor, isRunning } = require('./processes');

// Exercise the compiled server over LSP, including configuration requests and refreshes.
async function main() {
	if (process.platform === 'win32') {
		console.log('Strict-mode server checks skipped: fixture needs an executable script.');
		return;
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raven-strict-'));
	const log = path.join(dir, 'calls.jsonl');
	const blockedLog = path.join(dir, 'blocked.jsonl');
	const executable = path.join(dir, 'raven');
	fs.writeFileSync(executable, `#!${process.execPath}
const fs = require('fs');
// As a server (protocol 4), each request is a run of this script in its own process.
if (process.argv[2] === '--server') {
	let buffer = '';
	let previous = Promise.resolve();
	let current;
	// One run, which does not log its arguments: the server logs the request's.
	const run = (id, cwd, args) => new Promise(done => {
		const child = require('child_process').spawn(process.execPath, [__filename, ...args],
			{ cwd, detached: true, env: { ...process.env, RAVEN_FIXTURE_RUN: '1' } });
		current = { id, run: child, cancelled: false };
		let stdout = '', stderr = '';
		child.stdout.on('data', data => { stdout += data; });
		child.stderr.on('data', data => { stderr += data; });
		child.on('close', code => {
			const cancelled = current.cancelled;
			current = undefined;
			done({ cancelled, exit: code ?? 1, stdout, stderr });
		});
	});
	const answer = line => (async () => {
		const { id, cwd, args, partial } = JSON.parse(line);
		fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
		const send = answer => process.stdout.write(JSON.stringify({ id, ...answer }) + '\\n');
		if (partial) {
			// What type checking finds, as a run with --typeonly gives it, if it found no errors.
			// Like Raven, an --only naming no member is an error before type checking.
			const typed = await run(id, cwd, ['--typeonly', ...args.filter(arg => arg !== '--counterexamples')]);
			if (typed.cancelled) { send({ cancelled: true }); return; }
			let errors = true;
			try { const output = JSON.parse(typed.stdout); errors = (Array.isArray(output) ? output : output.errors).length > 0; } catch { /* no output */ }
			if (typed.exit === 0 && !errors) send({ partial: typed.stdout.trim(), phase: 'typed' });
		}
		const verified = await run(id, cwd, args);
		// Which members are still to be checked, those with a status, as pending, and then
		// the members' statuses and errors as the checks are done.
		try {
			const output = JSON.parse(verified.stdout);
			if (partial && !verified.cancelled && !Array.isArray(output)) {
				const members = output.members ?? [];
				if (members.some(m => m.status)) {
					send({ partial: JSON.stringify({ ...output, errors: [], members: members.map(m => m.status ? { ...m, status: 'pending' } : m) }), phase: 'scheduled' });
				}
				if (members.some(m => m.status) || output.errors.length > 0) {
					send({ partial: JSON.stringify({ members, errors: output.errors }), phase: 'progress' });
				}
			}
		} catch { /* no output */ }
		send(verified.cancelled ? { cancelled: true } : { exit: verified.exit, stdout: verified.stdout, stderr: verified.stderr });
	})();
	process.stdin.on('data', data => {
		buffer += data;
		let newline;
		while ((newline = buffer.indexOf('\\n')) >= 0) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			const message = JSON.parse(line);
			// A cancellation stops the run, as Raven's does, also its solver.
			if ('cancel' in message) {
				if (current && current.id === message.cancel) {
					current.cancelled = true;
					try { process.kill(-current.run.pid, 'SIGKILL'); } catch { current.run.kill('SIGKILL'); }
				}
				continue;
			}
			previous = previous.then(() => answer(line));
		}
	});
	return;
}
const args = process.argv.slice(2);
if (!process.env.RAVEN_FIXTURE_RUN) fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const file = args[args.length - 1];
const text = fs.readFileSync(file, 'utf8');
const location = { file, start_line: 2, start_col: 1, end_line: 2, end_col: 5 };
if (text.includes('CRASH') && (!text.includes('VERIFY_CRASH') || !args.includes('--typeonly'))) process.exit(2);
if (text.includes('BAD_JSON')) { console.log('invalid JSON'); process.exit(0); }
if (text.includes('BAD_PAYLOAD')) { console.log('{}'); process.exit(0); }
if (text.includes('EMPTY_RESPONSE')) process.exit(0);
const errors = [];
const dependencies = new Set();
const visit = (text, base) => {
	for (const match of text.matchAll(/include "([^"\\n]+)"/g)) {
		const dependency = require('path').resolve(base, match[1]);
		if (dependencies.has(dependency)) continue;
		dependencies.add(dependency);
		if (!fs.existsSync(dependency)) errors.push({ ...location, kind: 'Type', message: ['Missing included file'] });
		else {
			const included = fs.readFileSync(dependency, 'utf8');
			if (included.includes('INCLUDED_ERROR') && !args.includes('--typeonly')) errors.push({ ...location, kind: 'Verification', message: ['Included assertion failed'] });
			visit(included, require('path').dirname(dependency));
		}
	}
};
visit(text, args[args.indexOf('--base-dir') + 1]);
if (args.includes('--strict')) errors.push({ ...location, kind: 'Warning', message: ['Assumed termination'] });
if (text.includes('VERIFY_ERROR') && !args.includes('--typeonly')) errors.push({ ...location, kind: 'Verification', message: ['Assertion failed'] });
if (text.includes('CEX') && args.includes('--counterexamples')) {
	errors.push({ ...location, kind: 'Verification', message: ['Assertion failed'] });
	errors.push({ file: '', start_line: 0, start_col: -1, end_line: 0, end_col: -1, kind: 'Counterexample', certain: true, message: ['x = 3', 'CEX = 1'] });
	errors.push({ ...location, start_line: 1, end_line: 1, start_col: 0, end_col: 4, kind: 'Branch', message: ['then'] });
}
if (text.includes('LIMIT') && !args.includes('--typeonly')) errors.push({ file: '', start_line: 0, start_col: -1, end_line: 0, end_col: -1, kind: 'Limit', message: ['Stopped after 7 errors'] });
if (text.includes('TYPE_ERROR')) errors.push({ ...location, kind: 'Type', message: ['Type mismatch'] });
if (text.includes('RELATED_ERROR') && !args.includes('--typeonly')) {
	const related = (message, line, source = file) => ({ ...location, file: source, start_line: line, end_line: line, kind: 'RelatedLoc', message: [message] });
	const included = ${JSON.stringify(path.join(dir, 'included.rav'))};
	errors.push(related('Inherited declaration', 1, included));
	if (args.includes('--strict')) errors.push({ ...location, kind: 'Warning', message: ['Second assumption'] });
	errors.push(related('Leading assertion', 3));
	errors.push({ ...location, kind: 'Verification', message: ['Assertion failed'] });
	errors.push(related('Trailing assertion', 5));
	if (args.includes('--strict')) errors.push({ ...location, kind: 'Warning', message: ['Third assumption'] });
	errors.push(related('Included assertion', 7, included));
}
if ((text.includes('BLOCK_TYPE') && args.includes('--typeonly'))
	|| (text.includes('BLOCK_VERIFY') && !args.includes('--typeonly'))) {
	const solver = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
	fs.appendFileSync(${JSON.stringify(blockedLog)}, JSON.stringify([process.pid, solver.pid]) + '\\n');
	setInterval(() => {}, 1000);
	return;
}
const extent = { start_line: 2, start_col: 1, end_line: 2, end_col: 5 };
const members = text.includes('FOCUS') ? [{ ...location, name: 'M.p', kind: 'proc', extent }]
	: text.includes('MEMBERS') && !args.includes('--typeonly') ? [
	{ ...location, name: 'M.p', kind: 'proc', status: 'verified' },
	{ ...location, file: 'other.rav', name: 'q', kind: 'lemma', status: 'failed' }
] : [];
const symbols = text.includes('SYMBOLS') ? {
	references: [{ line: 1, start_col: 0, end_col: 7, symbol: 0 }],
	symbols: [{ name: 'M.SYMBOLS', kind: 'function', detail: 'func SYMBOLS()', definition: { ...location, start_line: 1, end_line: 1, end_col: 7 } }]
} : {};
// Like Raven, an --only naming no member is an error, reported with the members.
const only = args.indexOf('--only');
if (only >= 0 && !members.some(m => m.name === args[only + 1])) errors.push({ ...location, kind: 'Generic', message: ['There is no member ' + args[only + 1] + ' to verify'] });
const emit = () => console.log(JSON.stringify(args.includes('--lsp-annotations') ? { errors, annotations: [], members, ...symbols, dependencies: [...dependencies] } : errors));
if (text.includes('SLOW')) setTimeout(emit, 150); else emit();
`, { mode: 0o755 });
	const server = spawn(process.execPath, [path.join(__dirname, '../server/out/server.js'), '--stdio']);
	let nextId = 1;
	let buffer = Buffer.alloc(0);
	const pending = new Map();
	const refreshes = [];
	let inlayHintRefreshes = 0;
	const stateUpdates = [];
	const annotations = [];
	const dependencyUpdates = [];
	const progressDiagnostics = [];
	const invalidations = [];
	const stateWaiters = [];
	const settings = new Map();
	const uri = pathToFileURL(path.join(dir, 'sample.rav')).toString();
	const otherUri = pathToFileURL(path.join(dir, 'other.rav')).toString();
	const defaultSettings = { strict: false, maxNumberOfProblems: 100, smtTimeout: 10000, highlightRelatedLocations: true };
	const send = message => {
		const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
		server.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
		server.stdin.write(body);
	};
	const request = (method, params) => {
		const id = nextId++;
		const result = new Promise((resolve, reject) => {
			const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out: ${method}`)); }, 10000);
			pending.set(id, { resolve, reject, timer });
			send({ id, method, params });
		});
		return Object.assign(result, { id });
	};
	server.stdout.on('data', data => {
		buffer = Buffer.concat([buffer, data]);
		while (true) {
			const headerEnd = buffer.indexOf('\r\n\r\n');
			if (headerEnd < 0) break;
			const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd).toString())[1]);
			if (buffer.length < headerEnd + 4 + length) break;
			const message = JSON.parse(buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString());
			buffer = buffer.subarray(headerEnd + 4 + length);
			if (message.method && message.id !== undefined) {
				let result = null;
				if (message.method === 'workspace/configuration') {
					result = message.params.items.map(item => settings.get(item.scopeUri) ?? defaultSettings);
				} else if (message.method === 'workspace/diagnostic/refresh') {
					refreshes.shift()?.();
				} else if (message.method === 'workspace/inlayHint/refresh') {
					inlayHintRefreshes++;
				}
				send({ id: message.id, result });
			} else if (message.method === 'raven/verificationState') {
				stateUpdates.push(message.params);
				for (const waiter of [...stateWaiters]) {
					if (waiter.uri === message.params.uri && waiter.state === message.params.state) {
						stateWaiters.splice(stateWaiters.indexOf(waiter), 1);
						clearTimeout(waiter.timer);
						waiter.resolve(message.params);
					}
				}
			} else if (message.method === 'raven/dependencies') {
				dependencyUpdates.push(message.params);
			} else if (message.method === 'raven/progressDiagnostics') {
				progressDiagnostics.push(message.params);
			} else if (message.method === 'raven/verificationInvalidated') {
				invalidations.push(message.params);
			} else if (message.method === 'raven/inheritedContracts') {
				annotations.push(message.params);
			} else if (!message.method && pending.has(message.id)) {
				const { resolve, reject, timer } = pending.get(message.id);
				pending.delete(message.id);
				clearTimeout(timer);
				if (message.error) reject(new Error(JSON.stringify(message.error)));
				else resolve(message.result);
			}
		}
	});
	let stderr = '';
	server.stderr.on('data', data => { stderr += data; });
	const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
	const diagnostics = async (resource = uri) => {
		const start = stateUpdates.length;
		const annotationStart = annotations.length;
		const response = await request('textDocument/diagnostic', { textDocument: { uri: resource } });
		const updates = stateUpdates.slice(start).filter(update => update.uri === resource);
		assert.strictEqual(updates.length, 2);
		assert.strictEqual(updates[0].state, 'running');
		assert.notStrictEqual(updates[1].state, 'running');
		assert.strictEqual(updates[0].runId, updates[1].runId);
		assert.strictEqual(updates[0].version, updates[1].version);
		for (const annotation of annotations.slice(annotationStart).filter(update => update.uri === resource)) {
			assert.strictEqual(annotation.runId, updates[0].runId);
			assert.strictEqual(annotation.version, updates[0].version);
		}
		return response.items;
	};
	const waitForState = (uri, state) => new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`No ${state} state for ${uri}`)), 10000);
		stateWaiters.push({ uri, state, resolve, timer });
	});
	try {
		const initialized = await request('initialize', {
			processId: process.pid,
			initializationOptions: { raven: { executable } },
			capabilities: { workspace: { configuration: true, inlayHint: { refreshSupport: true } }, textDocument: { diagnostic: {}, publishDiagnostics: { relatedInformation: true } } }
		});
		assert.strictEqual(initialized.capabilities.hoverProvider, true);
		assert.strictEqual(initialized.capabilities.definitionProvider, true);
		assert.strictEqual(initialized.capabilities.documentSymbolProvider, true);
		assert.strictEqual(initialized.capabilities.inlayHintProvider, true);
		send({ method: 'initialized', params: {} });
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: 'raven', version: 1, text: 'program' } } });
		const initialRunning = waitForState(uri, 'running');
		const initialCheck = diagnostics();
		await initialRunning;
		send({ method: 'raven/executable', params: { executable, lspProtocol: 3 } });
		assert.deepStrictEqual(await initialCheck, []);
		assert.strictEqual(calls().length, 2);
		assert.strictEqual(stateUpdates.at(-1).state, 'succeeded');
		assert(calls().every(args => !args.includes('--strict')));
		console.log('  ok   strict mode defaults off');

		settings.set(uri, { ...defaultSettings, strict: true });
		let refreshTimer;
		const refreshed = new Promise((resolve, reject) => {
			refreshTimer = setTimeout(() => reject(new Error('No diagnostics refresh')), 10000);
			refreshes.push(() => { clearTimeout(refreshTimer); resolve(); });
		});
		send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
		await refreshed;
		const warnings = await diagnostics();
		assert.strictEqual(warnings.length, 1);
		assert.strictEqual(stateUpdates.at(-1).state, 'warnings');
		assert.strictEqual(warnings[0].severity, 2);
		assert.strictEqual(warnings[0].code, 'strict');
		assert.deepStrictEqual(warnings[0].range, { start: { line: 1, character: 1 }, end: { line: 1, character: 5 } });
		assert.strictEqual(calls().length, 4);
		assert(calls().slice(-2).every(args => args.includes('--strict')));
		assert(calls().at(-2).includes('--typeonly'));
		assert(!calls().at(-1).includes('--typeonly'));
		console.log('  ok   settings refresh enables warnings without stopping verification or duplicating them');

		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: otherUri, languageId: 'raven', version: 1, text: 'program' } } });
		assert.deepStrictEqual(await diagnostics(otherUri), []);
		assert(calls().slice(-2).every(args => !args.includes('--strict')));
		console.log('  ok   strict setting is resolved per document');

		send({ method: 'textDocument/didChange', params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: 'VERIFY_ERROR' }] } });
		assert.deepStrictEqual((await diagnostics()).map(d => d.severity), [2, 1]);
		assert.strictEqual(stateUpdates.at(-1).state, 'failed');
		console.log('  ok   warnings coexist with verification failures');

		send({ method: 'textDocument/didChange', params: { textDocument: { uri, version: 3 }, contentChanges: [{ text: 'TYPE_ERROR' }] } });
		const count = calls().length;
		assert.deepStrictEqual((await diagnostics()).map(d => d.severity), [2, 1]);
		assert.strictEqual(calls().length, count + 1);
		assert.strictEqual(stateUpdates.at(-1).state, 'failed');
		console.log('  ok   type errors still stop before verification');

		send({ method: 'textDocument/didChange', params: { textDocument: { uri, version: 4 }, contentChanges: [{ text: 'program' }] } });
		send({ method: 'raven/executable', params: { executable, lspProtocol: 2 } });
		const legacyStart = calls().length;
		const legacy = await diagnostics();
		assert.strictEqual(legacy.length, 1);
		assert.strictEqual(stateUpdates.at(-1).state, 'unavailable');
		assert.strictEqual(legacy[0].severity, 2);
		assert.match(legacy[0].message, /newer Raven verifier/);
		assert.strictEqual(calls().length, legacyStart + 1);
		assert(calls().slice(legacyStart).every(args => !args.includes('--strict')));
		console.log('  ok   older verifiers report unavailable strict diagnostics without receiving the flag');
		settings.set(uri, defaultSettings);
		let disableTimer;
		const disabled = new Promise((resolve, reject) => {
			disableTimer = setTimeout(() => reject(new Error('No diagnostics refresh')), 10000);
			refreshes.push(() => { clearTimeout(disableTimer); resolve(); });
		});
		send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
		await disabled;
		send({ method: 'raven/executable', params: { executable, lspProtocol: 3 } });
		assert.deepStrictEqual(await diagnostics(), []);
		assert(calls().slice(-2).every(args => !args.includes('--strict')));
		console.log('  ok   disabling strict mode clears warnings on the next check');
		const manualRefresh = new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('No manual diagnostics refresh')), 10000);
			refreshes.push(() => { clearTimeout(timer); resolve(); });
		});
		send({ method: 'raven/verify', params: { uri, strict: true } });
		await manualRefresh;
		assert.deepStrictEqual(await diagnostics(otherUri), []);
		assert.deepStrictEqual((await diagnostics()).map(d => d.code), ['strict']);
		assert(calls().slice(-2).every(args => args.includes('--strict')));
		const afterStrict = calls().length;
		const strictResultId = String(stateUpdates.at(-1).runId);
		const strictCached = await request('textDocument/diagnostic', {
			textDocument: { uri }, previousResultId: strictResultId
		});
		assert.strictEqual(strictCached.kind, 'unchanged');
		assert.strictEqual(calls().length, afterStrict);
		assert.strictEqual(stateUpdates.at(-1).state, 'warnings');
		assert.strictEqual(settings.get(uri).strict, false);
		assert.deepStrictEqual(await diagnostics(), []);
		assert(calls().slice(-2).every(args => !args.includes('--strict')));
		console.log('  ok   manual strict verification overrides settings for one check of the requested file');

		const retryUri = pathToFileURL(path.join(dir, 'strict-retry.rav')).toString();
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: retryUri, languageId: 'raven', version: 1, text: 'SLOW' } } });
		send({ method: 'raven/verify', params: { uri: retryUri, strict: true } });
		const retryStart = calls().length;
		const firstRunning = waitForState(retryUri, 'running');
		const firstPull = request('textDocument/diagnostic', { textDocument: { uri: retryUri } });
		const firstResult = firstPull.catch(error => error);
		await firstRunning;
		await waitFor(() => calls().length > retryStart);
		const strictReport = await request('textDocument/diagnostic', { textDocument: { uri: retryUri } });
		assert.deepStrictEqual(strictReport.items.map(d => d.code), ['strict']);
		assert((await firstResult) instanceof Error);
		const afterRetry = calls().length;
		const sameReport = await request('textDocument/diagnostic', {
			textDocument: { uri: retryUri }, previousResultId: strictReport.resultId
		});
		assert.strictEqual(sameReport.kind, 'unchanged');
		assert.strictEqual(calls().length, afterRetry);
		assert.deepStrictEqual(await diagnostics(retryUri), []);
		console.log('  ok   strict command survives superseded diagnostic pulls and cached results retain warnings');

		const ordinaryRefresh = new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('No manual diagnostics refresh')), 10000);
			refreshes.push(() => { clearTimeout(timer); resolve(); });
		});
		send({ method: 'raven/verify', params: { uri } });
		await ordinaryRefresh;
		assert.deepStrictEqual(await diagnostics(), []);
		assert(calls().slice(-2).every(args => !args.includes('--strict')));
		console.log('  ok   ordinary verification continues using the configured mode');
		for (const strict of [true, false]) {
			const resource = pathToFileURL(path.join(dir, strict ? 'strict-related.rav' : 'related.rav')).toString();
			settings.set(resource, { ...defaultSettings, strict });
			send({ method: 'textDocument/didOpen', params: { textDocument: { uri: resource, languageId: 'raven', version: 1, text: 'RELATED_ERROR' } } });
			const items = await diagnostics(resource);
			const warnings = items.filter(d => d.severity === 2);
			assert.strictEqual(warnings.length, strict ? 3 : 0);
			assert(warnings.every(d => d.relatedInformation === undefined));
			const failures = items.filter(d => d.severity === 1);
			assert.strictEqual(failures.length, 1);
			assert.deepStrictEqual(failures[0].relatedInformation.map(r => r.message), [
				'Inherited declaration', 'Leading assertion', 'Trailing assertion', 'Included assertion'
			]);
			const includedUri = pathToFileURL(path.join(dir, 'included.rav')).toString();
			assert.deepStrictEqual(failures[0].relatedInformation.map(r => r.location.uri), [
				includedUri, resource, resource, includedUri
			]);
			assert.deepStrictEqual(items.filter(d => d.severity === 3).map(d => d.range.start.line), [2, 4]);
			console.log(`  ok   leading and trailing related locations belong to the error with strict mode ${strict ? 'on' : 'off'}`);
		}
		for (const text of ['CRASH', 'VERIFY_CRASH', 'BAD_JSON', 'BAD_PAYLOAD', 'EMPTY_RESPONSE']) {
			const resource = pathToFileURL(path.join(dir, `${text}.rav`)).toString();
			send({ method: 'textDocument/didOpen', params: { textDocument: { uri: resource, languageId: 'raven', version: 1, text } } });
			const before = calls().length;
			assert.strictEqual((await diagnostics(resource)).length, 1);
			assert.strictEqual(calls().length, before + (text === 'VERIFY_CRASH' ? 2 : 1));
			assert.strictEqual(stateUpdates.at(-1).state, 'unavailable');
			assert(stateUpdates.at(-1).message);
		}
		console.log('  ok   crashes and invalid responses report unavailable without retrying verification');

		send({ method: 'raven/executable', params: { executable: path.join(dir, 'missing-verifier'), lspProtocol: 3 } });
		const beforeMissing = calls().length;
		assert.strictEqual((await diagnostics()).length, 1);
		assert.strictEqual(calls().length, beforeMissing);
		assert.strictEqual(stateUpdates.at(-1).state, 'unavailable');
		send({ method: 'raven/executable', params: { executable, lspProtocol: 3 } });
		console.log('  ok   a missing executable cannot produce a success state');

		assert(calls().every(args => !args.includes('--max-errors')));
		const limitUri = pathToFileURL(path.join(dir, 'limit.rav')).toString();
		send({ method: 'raven/executable', params: { executable, lspProtocol: 4 } });
		for (const maxNumberOfProblems of [7, 0]) {
			settings.set(limitUri, { ...defaultSettings, maxNumberOfProblems });
			send({ method: 'textDocument/didOpen', params: { textDocument: { uri: limitUri, languageId: 'raven', version: 1, text: 'program' } } });
			assert.deepStrictEqual(await diagnostics(limitUri), []);
			// Protocol 4: one run, which answers the type check first.
			assert.strictEqual(calls().at(-1)[calls().at(-1).indexOf('--max-errors') + 1], String(maxNumberOfProblems));
			send({ method: 'textDocument/didClose', params: { textDocument: { uri: limitUri } } });
		}
		settings.set(limitUri, { ...defaultSettings, maxNumberOfProblems: 7 });
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: limitUri, languageId: 'raven', version: 1, text: 'VERIFY_ERROR LIMIT' } } });
		const limited = await diagnostics(limitUri);
		assert.deepStrictEqual(limited.map(d => d.severity), [1, 3]);
		assert.deepStrictEqual(limited[1].range, { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } });
		assert.match(limited[1].message, /after 7 errors.*ravenServer\.maxNumberOfProblems/);
		assert.strictEqual(stateUpdates.at(-1).state, 'failed');
		send({ method: 'textDocument/didClose', params: { textDocument: { uri: limitUri } } });
		send({ method: 'raven/executable', params: { executable, lspProtocol: 3 } });
		console.log('  ok   the limit on problems is passed to verifiers supporting protocol 4 only, and its note names the setting');

		const backendUri = pathToFileURL(path.join(dir, 'backend.rav')).toString();
		settings.set(backendUri, { ...defaultSettings, backend: 'symbolic' });
		for (const lspProtocol of [5, 4]) {
			send({ method: 'raven/executable', params: { executable, lspProtocol } });
			send({ method: 'textDocument/didOpen', params: { textDocument: { uri: backendUri, languageId: 'raven', version: 1, text: 'program' } } });
			const found = await diagnostics(backendUri);
			const args = calls().at(-1);
			if (lspProtocol >= 5) {
				assert.strictEqual(args[args.indexOf('--backend') + 1], 'symbolic');
				assert.deepStrictEqual(found, []);
			} else {
				assert(!args.includes('--backend'));
				assert.deepStrictEqual(found.map(d => d.severity), [2]);
				assert.match(found[0].message, /symbolic backend requires .*protocol 5/);
			}
			send({ method: 'textDocument/didClose', params: { textDocument: { uri: backendUri } } });
		}
		send({ method: 'raven/executable', params: { executable, lspProtocol: 3 } });
		console.log('  ok   the backend is passed to verifiers supporting protocol 5 only, and an older one warns of the symbolic backend');

		const timeoutUri = pathToFileURL(path.join(dir, 'timeout.rav')).toString();
		settings.set(timeoutUri, { ...defaultSettings, smtTimeout: 2500 });
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: timeoutUri, languageId: 'raven', version: 1, text: 'program' } } });
		assert.deepStrictEqual(await diagnostics(timeoutUri), []);
		assert(calls().slice(-2).every(args => args[args.indexOf('--smt-timeout') + 1] === '2500'));
		send({ method: 'textDocument/didClose', params: { textDocument: { uri: timeoutUri } } });
		console.log('  ok   the SMT timeout is passed to the verifier');

		const symbolsUri = pathToFileURL(path.join(dir, 'symbols.rav')).toString();
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: symbolsUri, languageId: 'raven', version: 1, text: 'SYMBOLS' } } });
		assert.deepStrictEqual(await diagnostics(symbolsUri), []);
		const position = { textDocument: { uri: symbolsUri }, position: { line: 0, character: 3 } };
		const hover = await request('textDocument/hover', position);
		assert.match(hover.contents.value, /func SYMBOLS\(\)/);
		assert.deepStrictEqual(await request('textDocument/definition', position), {
			uri: symbolsUri, range: { start: { line: 0, character: 1 }, end: { line: 0, character: 7 } }
		});
		send({ method: 'textDocument/didChange', params: { textDocument: { uri: symbolsUri, version: 2 }, contentChanges: [{ text: '\nSYMBOLS' }] } });
		assert.match((await request('textDocument/hover', { ...position, position: { line: 1, character: 3 } })).contents.value, /SYMBOLS/);
		send({ method: 'textDocument/didClose', params: { textDocument: { uri: symbolsUri } } });
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: symbolsUri, languageId: 'raven', version: 1, text: 'SYMBOLS' } } });
		assert.strictEqual(await request('textDocument/hover', position), null);
		send({ method: 'textDocument/didClose', params: { textDocument: { uri: symbolsUri } } });
		console.log('  ok   hovers and definitions come from the names of the latest check, and closing forgets them');

		send({ method: 'raven/executable', params: { executable, lspProtocol: 4 } });
		const focusUri = pathToFileURL(path.join(dir, 'focus.rav')).toString();
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: focusUri, languageId: 'raven', version: 1, text: 'FOCUS' } } });
		assert.deepStrictEqual(await diagnostics(focusUri), []);
		const focusStart = stateUpdates.length;
		send({ method: 'raven/focus', params: { uri: focusUri, name: 'M.p' } });
		assert.deepStrictEqual(await diagnostics(focusUri), []);
		const verification = calls().at(-1);
		assert(!verification.includes('--typeonly'));
		assert.strictEqual(verification[verification.indexOf('--only') + 1], 'M.p');
		assert(stateUpdates.slice(focusStart).filter(u => u.uri === focusUri).every(u => u.focus === 'M.p'));
		send({ method: 'textDocument/didChange', params: { textDocument: { uri: focusUri, version: 2 }, contentChanges: [{ text: 'FOCUS edited' }] } });
		assert.deepStrictEqual(await diagnostics(focusUri), []);
		assert(calls().at(-1).includes('--only'));
		send({ method: 'raven/focus', params: { uri: focusUri, name: 'M.gone' } });
		assert.deepStrictEqual(await diagnostics(focusUri), []);
		assert(!calls().at(-1).includes('--only'));
		assert.strictEqual(stateUpdates.at(-1).focus, undefined);
		const outline = await request('textDocument/documentSymbol', { textDocument: { uri: focusUri } });
		assert.deepStrictEqual(outline.map(symbol => [symbol.name, symbol.detail]), [['p', 'proc']]);
		send({ method: 'raven/focus', params: { uri: focusUri, name: 'M.p' } });
		await diagnostics(focusUri);
		send({ method: 'raven/focus', params: { uri: focusUri } });
		await diagnostics(focusUri);
		assert(!calls().at(-1).includes('--only'));
		send({ method: 'textDocument/didClose', params: { textDocument: { uri: focusUri } } });
		send({ method: 'raven/executable', params: { executable, lspProtocol: 3 } });
		console.log('  ok   a focus is verified alone across edits until cleared, and dropped when its name is gone');

		send({ method: 'raven/executable', params: { executable, lspProtocol: 4 } });
		const cexUri = pathToFileURL(path.join(dir, 'cex.rav')).toString();
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: cexUri, languageId: 'raven', version: 1, text: 'line one\nCEX failing' } } });
		const refreshesBefore = inlayHintRefreshes;
		const cexDiagnostics = await diagnostics(cexUri);
		assert(inlayHintRefreshes > refreshesBefore, 'Inlay hints are refreshed after a check');
		assert.deepStrictEqual(cexDiagnostics.map(d => d.message), ['[Verification Error] Assertion failed']);
		assert(calls().at(-1).includes('--counterexamples') && !calls().at(-1).includes('--typeonly'));
		// The failure is reported while the check runs, too.
		assert.deepStrictEqual(progressDiagnostics.filter(p => p.uri === cexUri).at(-1).diagnostics.map(d => d.message),
			['[Verification Error] Assertion failed']);
		const hints = await request('textDocument/inlayHint', { textDocument: { uri: cexUri }, range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } } });
		assert.deepStrictEqual(hints.map(h => [h.position, h.label]),
			[[{ line: 1, character: 5 }, 'CEX = 1'], [{ line: 0, character: 4 }, '→ then (failure on line 2)']]);
		send({ method: 'textDocument/didClose', params: { textDocument: { uri: cexUri } } });
		send({ method: 'raven/executable', params: { executable, lspProtocol: 3 } });
		console.log('  ok   counterexamples come with failures from protocol 4 on, as refreshed inlay hints and not as diagnostics');

		send({ method: 'raven/executable', params: { executable, lspProtocol: 4 } });
		const membersUri = pathToFileURL(path.join(dir, 'members.rav')).toString();
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: membersUri, languageId: 'raven', version: 1, text: 'MEMBERS' } } });
		const annotationStart = annotations.length;
		assert.deepStrictEqual(await diagnostics(membersUri), []);
		const reported = annotations.slice(annotationStart).filter(a => a.uri === membersUri);
		assert.deepStrictEqual(reported.map(a => a.members.length), [0, 1, 1, 1]);
		assert.deepStrictEqual(reported.map(a => a.phase), ['typed', 'scheduled', 'progress', 'final']);
		assert.strictEqual(reported[1].members[0].status, 'pending');
		assert.strictEqual(reported[2].members[0].status, 'verified');
		assert.deepStrictEqual(reported[2].modules, reported[1].modules);
		assert.deepStrictEqual(reported[3].members[0], {
			range: { start: { line: 1, character: 1 }, end: { line: 1, character: 5 } },
			name: 'M.p', kind: 'proc', status: 'verified'
		});
		send({ method: 'textDocument/didClose', params: { textDocument: { uri: membersUri } } });
		send({ method: 'raven/executable', params: { executable, lspProtocol: 3 } });
		console.log('  ok   the status of the members of the checked document reaches the client, also while they are checked');

		const resource = pathToFileURL(path.join(dir, 'overlap.rav')).toString();
		for (const changeVersion of [true, false]) {
			send({ method: 'textDocument/didOpen', params: { textDocument: { uri: resource, languageId: 'raven', version: 1, text: 'SLOW' } } });
			const running = waitForState(resource, 'running');
			const oldResult = request('textDocument/diagnostic', { textDocument: { uri: resource } }).then(
				() => { throw new Error('Obsolete verification returned diagnostics'); }, error => error);
			const oldRun = await running;
			if (changeVersion) send({ method: 'textDocument/didChange', params: { textDocument: { uri: resource, version: 2 }, contentChanges: [{ text: 'program' }] } });
			const fresh = await request('textDocument/diagnostic', { textDocument: { uri: resource } });
			assert.deepStrictEqual(fresh.items, []);
			assert.match((await oldResult).message, /Verification superseded/);
			assert.deepStrictEqual(stateUpdates.filter(update => update.runId === oldRun.runId).map(update => update.state), ['running']);
			const latest = stateUpdates.at(-1);
			assert.strictEqual(latest.uri, resource);
			assert.strictEqual(latest.version, changeVersion ? 2 : 1);
			assert.strictEqual(latest.state, 'succeeded');
			assert(latest.runId > oldRun.runId);
			if (changeVersion) assert(annotations.filter(a => a.uri === resource).every(a => a.version === 2));
			send({ method: 'textDocument/didClose', params: { textDocument: { uri: resource } } });
		}
		console.log('  ok   obsolete versions and superseded runs cannot publish final state or diagnostics');
		const blockedCalls = () => fs.existsSync(blockedLog)
			? fs.readFileSync(blockedLog, 'utf8').trim().split('\n').map(JSON.parse) : [];
		const includedDir = path.join(dir, 'includes');
		fs.mkdirSync(includedDir);
		const middle = path.join(includedDir, 'middle.rav');
		const leaf = path.join(includedDir, 'leaf.rav');
		const additional = path.join(includedDir, 'additional.rav');
		fs.writeFileSync(middle, 'include "./leaf.rav"');
		fs.writeFileSync(leaf, 'include "middle.rav"');
		fs.writeFileSync(additional, '');
		const includedRoot = pathToFileURL(path.join(dir, 'include-root.rav')).toString();
		const includedText = 'include "includes/middle.rav"';
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: includedRoot, languageId: 'raven', version: 1, text: includedText } } });
		let includeReport = await request('textDocument/diagnostic', { textDocument: { uri: includedRoot } });
		assert.deepStrictEqual(includeReport.items, []);
		assert.deepStrictEqual(new Set(dependencyUpdates.at(-1).dependencies), new Set([middle, leaf].map(file => pathToFileURL(file).toString())));
		const unrelated = await request('textDocument/diagnostic', { textDocument: { uri: otherUri } });
		const unchanged = (uri, previousResultId) => request('textDocument/diagnostic', { textDocument: { uri }, previousResultId });
		assert.strictEqual((await unchanged(includedRoot, includeReport.resultId)).kind, 'unchanged');
		const beforeEmptyChanges = invalidations.length;
		send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [] } });
		assert.strictEqual((await unchanged(includedRoot, includeReport.resultId)).kind, 'unchanged');
		assert.strictEqual(invalidations.length, beforeEmptyChanges);

		const changed = async (file, type = 2, method = 'workspace/didChangeWatchedFiles') => {
			const refresh = new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('No include diagnostics refresh')), 10000);
				refreshes.push(() => { clearTimeout(timer); resolve(); });
			});
			const fileUri = pathToFileURL(file).toString();
			send({ method, params: method === 'textDocument/didSave' ? { textDocument: { uri: fileUri } } : { changes: [{ uri: fileUri, type }] } });
			await refresh;
		};
		fs.writeFileSync(leaf, 'INCLUDED_ERROR');
		const beforeIncludedChange = invalidations.length;
		await changed(leaf);
		assert(invalidations.slice(beforeIncludedChange).some(update => update.uri === includedRoot && update.version === 1));
		assert(!invalidations.slice(beforeIncludedChange).some(update => update.uri === otherUri));
		const beforeUnrelated = calls().length;
		assert.strictEqual((await unchanged(otherUri, unrelated.resultId)).kind, 'unchanged');
		assert.strictEqual(calls().length, beforeUnrelated);
		includeReport = await unchanged(includedRoot, includeReport.resultId);
		assert.strictEqual(includeReport.kind, 'full');
		assert.strictEqual(includeReport.items[0].severity, 1);
		console.log('  ok   transitive include changes invalidate the unchanged root version and reuse unrelated results');

		fs.unlinkSync(leaf);
		await changed(leaf, 3);
		includeReport = await unchanged(includedRoot, includeReport.resultId);
		assert.match(includeReport.items[0].message, /Missing included file/);
		assert(dependencyUpdates.at(-1).dependencies.includes(pathToFileURL(leaf).toString()));
		fs.writeFileSync(leaf, 'include "additional.rav"');
		await changed(leaf, 1);
		includeReport = await unchanged(includedRoot, includeReport.resultId);
		assert.deepStrictEqual(includeReport.items, []);
		assert(dependencyUpdates.at(-1).dependencies.includes(pathToFileURL(additional).toString()));
		fs.writeFileSync(additional, 'INCLUDED_ERROR');
		await changed(additional);
		includeReport = await unchanged(includedRoot, includeReport.resultId);
		assert.strictEqual(includeReport.items.length, 1);
		console.log('  ok   deleting, creating and adding transitive includes refreshes diagnostics and updates dependencies');

		const leafUri = pathToFileURL(leaf).toString();
		send({ method: 'textDocument/didOpen', params: { textDocument: { uri: leafUri, languageId: 'raven', version: 1, text: 'include "additional.rav"' } } });
		const beforeUnsaved = invalidations.length;
		send({ method: 'textDocument/didChange', params: { textDocument: { uri: leafUri, version: 2 }, contentChanges: [{ text: '' }] } });
		assert.strictEqual((await unchanged(includedRoot, includeReport.resultId)).kind, 'unchanged');
		assert(!invalidations.slice(beforeUnsaved).some(update => update.uri === includedRoot));
		fs.writeFileSync(leaf, '');
		await changed(leaf, 2, 'textDocument/didSave');
		includeReport = await unchanged(includedRoot, includeReport.resultId);
		assert.deepStrictEqual(includeReport.items, []);
		assert(!dependencyUpdates.at(-1).dependencies.includes(pathToFileURL(additional).toString()));
		const beforeRemovedInclude = invalidations.length;
		await changed(additional);
		assert(!invalidations.slice(beforeRemovedInclude).some(update => update.uri === includedRoot));
		assert.strictEqual((await unchanged(includedRoot, includeReport.resultId)).kind, 'unchanged');
		console.log('  ok   dependent checks use saved includes and stop tracking removed dependencies');

		const newlyIncluded = path.join(dir, 'newly-included.rav');
		fs.writeFileSync(newlyIncluded, '');
		send({ method: 'textDocument/didChange', params: { textDocument: { uri: includedRoot, version: 2 }, contentChanges: [{ text: 'include "newly-included.rav"\nSLOW' }] } });
		const beforeDiscovery = calls().length;
		const discovering = request('textDocument/diagnostic', { textDocument: { uri: includedRoot } }).catch(error => error);
		await waitFor(() => calls().length > beforeDiscovery);
		fs.writeFileSync(newlyIncluded, 'INCLUDED_ERROR');
		await changed(newlyIncluded);
		assert.match((await discovering).message, /Verification superseded/);
		includeReport = await request('textDocument/diagnostic', { textDocument: { uri: includedRoot } });
		assert.strictEqual(includeReport.items.length, 1);
		assert(dependencyUpdates.at(-1).dependencies.includes(pathToFileURL(newlyIncluded).toString()));
		console.log('  ok   file changes during discovery of a new include graph reject the obsolete check');

		// The graph is already known when the full check starts; a disk change must kill it.
		send({ method: 'textDocument/didChange', params: { textDocument: { uri: includedRoot, version: 3 }, contentChanges: [{ text: includedText + '\nBLOCK_VERIFY' }] } });
		const beforeBlockedInclude = blockedCalls().length;
		const blockedRequest = request('textDocument/diagnostic', { textDocument: { uri: includedRoot } }).catch(error => error);
		await waitFor(() => blockedCalls().length > beforeBlockedInclude);
		const includePids = blockedCalls().at(-1);
		await changed(leaf);
		assert.match((await blockedRequest).message, /Verification superseded/);
		await waitFor(() => includePids.every(pid => !isRunning(pid)));
		assert.strictEqual(invalidations.at(-1).version >= 1, true);
		send({ method: 'textDocument/didClose', params: { textDocument: { uri: includedRoot } } });
		const beforeClosedInclude = invalidations.length;
		await changed(leaf);
		assert(!invalidations.slice(beforeClosedInclude).some(update => update.uri === includedRoot));
		console.log('  ok   included-file changes cancel running verifier trees and closed roots no longer refresh');

		const scenarios = ['edit' , 'replace', 'close', 'request', 'manual', 'executable', 'settings', 'shutdown'];
		for (const action of scenarios) {
			const target = pathToFileURL(path.join(dir, `cancel-${action}.rav`)).toString();
			const before = blockedCalls().length;
			send({ method: 'textDocument/didOpen', params: { textDocument: { uri: target, languageId: 'raven', version: 1, text: action === 'close' ? 'BLOCK_TYPE' : 'BLOCK_VERIFY' } } });
			const running = waitForState(target, 'running');
			const oldRequest = request('textDocument/diagnostic', { textDocument: { uri: target } });
			const oldResult = oldRequest.then(() => { throw new Error('Cancelled verification succeeded'); }, error => error);
			const run = await running;
			await waitFor(() => blockedCalls().length > before);
			const pids = blockedCalls().at(-1);
			assert(pids.every(isRunning));
			if (action === 'edit') {
				send({ method: 'textDocument/didChange', params: { textDocument: { uri: target, version: 2 }, contentChanges: [{ text: 'program' }] } });
			} else if (action === 'replace') {
				// The document version is unchanged: only the newer request cancels it.
				const replacement = request('textDocument/diagnostic', { textDocument: { uri: target } });
				const replacementResult = replacement.catch(error => error);
				await waitFor(() => blockedCalls().length > before + 1);
				send({ method: '$/cancelRequest', params: { id: replacement.id } });
				await replacementResult;
				await waitFor(() => blockedCalls().at(-1).every(pid => !isRunning(pid)));
			} else if (action === 'close') {
				send({ method: 'textDocument/didClose', params: { textDocument: { uri: target } } });
			} else if (action === 'request') {
				send({ method: '$/cancelRequest', params: { id: oldRequest.id } });
			} else if (action === 'manual') {
				send({ method: 'raven/verify', params: { uri: target } });
			} else if (action === 'executable') {
				send({ method: 'raven/executable', params: { executable, lspProtocol: 2 } });
			} else if (action === 'settings') {
				settings.set(target, { ...defaultSettings, strict: true });
				send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
			} else {
				await request('shutdown', null);
			}
			const cancelled = JSON.parse((await oldResult).message);
			assert.match(cancelled.message, /Verification superseded/);
			assert.strictEqual(cancelled.code, action === 'request' ? -32800 : -32802);
			assert.strictEqual(cancelled.data.retriggerRequest, !['replace', 'close', 'request', 'shutdown'].includes(action));
			await waitFor(() => pids.every(pid => !isRunning(pid)));
			assert.deepStrictEqual(stateUpdates.filter(update => update.runId === run.runId).map(update => update.state), ['running']);
			if (action !== 'shutdown') {
				if (action === 'executable') send({ method: 'raven/executable', params: { executable, lspProtocol: 3 } });
				if (action !== 'close') send({ method: 'textDocument/didClose', params: { textDocument: { uri: target } } });
				assert.deepStrictEqual(await diagnostics(otherUri), []);
			}
			console.log(`  ok   ${action} cancels Raven and solver without publishing a failure`);
		}
		assert.strictEqual(stderr, '');
		send({ method: 'exit' });
	} finally {
		if (fs.existsSync(blockedLog)) {
			for (const [pid, solverPid] of fs.readFileSync(blockedLog, 'utf8').trim().split('\n').map(JSON.parse)) {
				for (const target of [pid, solverPid]) {
					if (isRunning(target)) process.kill(target, 'SIGKILL');
				}
			}
		}
		server.kill();
		for (const { timer } of pending.values()) clearTimeout(timer);
		for (const { timer } of stateWaiters) clearTimeout(timer);
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

main().catch(error => { console.error(error); process.exitCode = 1; });
