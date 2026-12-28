// typecost.js <module> compile|run: loads a module; the caller reads the memory of the process
const [name, mode] = arguments, module = new WebAssembly.Module(readFile(name, 'binary'));
globalThis.keep = [module];
if (mode === 'run') keep.push(new WebAssembly.Instance(module, {}));
