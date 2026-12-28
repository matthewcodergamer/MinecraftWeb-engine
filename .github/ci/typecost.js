const name = scriptArgs()[0], bytes = readFile(name, 'binary');
function scriptArgs() { return typeof arguments !== 'undefined' && globalThis.arguments ? globalThis.arguments : []; }
const mb = () => { fullGC(); fullGC(); return memoryFootprint().current / 1048576; };
const before = mb(), module = new WebAssembly.Module(bytes), compiled = mb();
let instance; try { instance = new WebAssembly.Instance(module, {}); } catch (e) { print('instance: ' + e); }
const after = mb();
print('COST ' + name.replace(/.*\//, '').padEnd(34) + ' types ' + (compiled - before).toFixed(1) + ' MB, instance ' + (after - compiled).toFixed(1) + ' MB');
