//! Splits the game's Wasm module so that a browser holds only the code that is used.
//!
//! Safari prepares every function of a module when it compiles it and keeps several times its size in
//! memory. The game's module is so big that an iPhone closes the page. Here the functions that no
//! recorded play session called ("cold") leave the main module and go into small packages. The first
//! call of a cold function loads its package:
//!
//!   main module     hot functions, and for each cold function they mention a small stand-in that asks
//!                   for the package if its table slot is empty and then calls through that slot
//!   cold package    its functions, with imports for what they use of the main module; loading it
//!                   fills its table slots
//!
//! Statics (Wasm globals) stay in the main module. A package reads and writes them through accessor
//! functions, so that the main module does not have to export tens of thousands of globals.
//!
//!   wasmsplit stat       <module>
//!   wasmsplit instrument <module> <out> <names>          counts calls per function; names, one a line
//!   wasmsplit used       <out list> <names>...           a list for `split` from one or more recordings
//!   wasmsplit split      <module> <list> <out module> <out packages> [package KB] [--names]
//!
//! The list holds a 24-bit hash of each used function's name, sorted, as LEB128 differences. A function
//! that is wrongly on it only costs a little memory, and one that is missing only loads later.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Write;
use wasm_encoder::reencode::Reencode;
type ReError = wasm_encoder::reencode::Error;
use wasm_encoder as we;
use wasmparser as wp;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
struct Module<'a> {
    groups: Vec<wp::RecGroup>,
    types: Vec<wp::SubType>,
    group_of: Vec<u32>,
    group_start: Vec<u32>,
    imports: Vec<wp::Import<'a>>,
    imported_funcs: u32,
    imported_globals: u32,
    imported_tables: u32,
    imported_tags: u32,
    func_types: Vec<u32>,
    tables: Vec<wp::Table<'a>>,
    memories: Vec<wp::MemoryType>,
    tags: Vec<wp::TagType>,
    global_types: Vec<wp::GlobalType>,
    globals: Vec<wp::Global<'a>>,
    exports: Vec<wp::Export<'a>>,
    start: Option<u32>,
    elements: Vec<wp::Element<'a>>,
    bodies: Vec<wp::FunctionBody<'a>>,
    data: Vec<wp::Data<'a>>,
    data_count: Option<u32>,
    customs: Vec<(&'a str, &'a [u8])>,
    names: Vec<String>,
}

impl<'a> Module<'a> {
    fn parse(bytes: &'a [u8]) -> Res<Module<'a>> {
        let mut m = Module::default();
        let mut parser = wp::Parser::new(0);
        parser.set_features(wp::WasmFeatures::all());
        for payload in parser.parse_all(bytes) {
            match payload? {
                wp::Payload::TypeSection(r) => for g in r {
                    let g = g?;
                    m.group_start.push(m.types.len() as u32);
                    for t in g.types() { m.group_of.push(m.groups.len() as u32); m.types.push(t.clone()); }
                    m.groups.push(g);
                },
                wp::Payload::ImportSection(r) => for i in r.into_imports() {
                    let i = i?;
                    match i.ty {
                        wp::TypeRef::Func(t) | wp::TypeRef::FuncExact(t) => { m.func_types.push(t); m.imported_funcs += 1; }
                        wp::TypeRef::Global(g) => { m.global_types.push(g); m.imported_globals += 1; }
                        wp::TypeRef::Table(_) => m.imported_tables += 1,
                        wp::TypeRef::Tag(t) => { m.tags.push(t); m.imported_tags += 1; }
                        wp::TypeRef::Memory(t) => m.memories.push(t),
                    }
                    m.imports.push(i);
                },
                wp::Payload::FunctionSection(r) => for t in r { m.func_types.push(t?); },
                wp::Payload::TableSection(r) => for t in r { m.tables.push(t?); },
                wp::Payload::MemorySection(r) => for t in r { m.memories.push(t?); },
                wp::Payload::TagSection(r) => for t in r { m.tags.push(t?); },
                wp::Payload::GlobalSection(r) => for g in r { let g = g?; m.global_types.push(g.ty); m.globals.push(g); },
                wp::Payload::ExportSection(r) => for e in r { m.exports.push(e?); },
                wp::Payload::StartSection { func, .. } => m.start = Some(func),
                wp::Payload::ElementSection(r) => for e in r { m.elements.push(e?); },
                wp::Payload::CodeSectionEntry(b) => m.bodies.push(b),
                wp::Payload::DataCountSection { count, .. } => m.data_count = Some(count),
                wp::Payload::DataSection(r) => for d in r { m.data.push(d?); },
                wp::Payload::CustomSection(c) => m.customs.push((c.name(), c.data())),
                _ => {}
            }
        }
        m.names = vec![String::new(); m.func_types.len()];
        for (name, data) in &m.customs {
            if *name != "name" { continue; }
            // Read by hand: the compiler does not write the names in order, which the library refuses.
            let mut r = wp::BinaryReader::new(data, 0);
            while !r.eof() {
                let (kind, size) = (r.read_u8()?, r.read_var_u32()?);
                let mut sub = wp::BinaryReader::new(r.read_bytes(size as usize)?, 0);
                if kind != 1 { continue; }
                for _ in 0..sub.read_var_u32()? {
                    let (i, n) = (sub.read_var_u32()?, sub.read_string()?);
                    if let Some(s) = m.names.get_mut(i as usize) { *s = n.to_string(); }
                }
            }
        }
        // Two functions may share a name; a function's place among its namesakes tells them apart.
        let mut seen: HashMap<String, u32> = HashMap::new();
        for (i, n) in m.names.iter_mut().enumerate() {
            if n.is_empty() { *n = format!("unnamed#{i}"); }
            let k = seen.entry(n.clone()).or_insert(0);
            *k += 1;
            if *k > 1 { *n = format!("{n}#{k}"); }
        }
        Ok(m)
    }
    fn body(&self, f: u32) -> &wp::FunctionBody<'a> { &self.bodies[(f - self.imported_funcs) as usize] }
    fn size(&self, f: u32) -> usize { let r = self.body(f).range(); (r.end - r.start) as usize }
}

/// The class a function belongs to; functions the compiler made for a class count to it.
fn class_of(name: &str) -> &str {
    let n = name.strip_prefix('&').unwrap_or(name);
    let end = n.find("::").or_else(|| n.find('@')).or_else(|| n.find('#')).unwrap_or(n.len());
    &n[..end]
}

// ------------------------------------------------------------------------------------------ types

fn heap_refs(h: &wp::HeapType, out: &mut dyn FnMut(u32)) {
    if let wp::HeapType::Concrete(i) | wp::HeapType::Exact(i) = h { out(i.as_module_index().expect("module index")); }
}
fn val_refs(v: &wp::ValType, out: &mut dyn FnMut(u32)) { if let wp::ValType::Ref(r) = v { heap_refs(&r.heap_type(), out) } }
fn storage_refs(s: &wp::StorageType, out: &mut dyn FnMut(u32)) { if let wp::StorageType::Val(v) = s { val_refs(v, out) } }
fn type_refs(t: &wp::SubType, out: &mut dyn FnMut(u32)) {
    for s in t.supertype_idxs.iter() { out(s.as_module_index().expect("module index")); }
    match &t.composite_type.inner {
        wp::CompositeInnerType::Func(f) => for v in f.params().iter().chain(f.results()) { val_refs(v, out) },
        wp::CompositeInnerType::Array(a) => storage_refs(&a.0.element_type, out),
        wp::CompositeInnerType::Struct(s) => for f in s.fields.iter() { storage_refs(&f.element_type, out) },
        wp::CompositeInnerType::Cont(_) => panic!("continuation types are not supported"),
    }
}

/// Equal type groups become one: the compiler writes a function's type again for every function.
struct Canon { rep_group: Vec<u32>, rep_type: Vec<u32> }
fn canonical(m: &Module) -> Canon {
    let mut known: HashMap<Vec<u64>, u32> = HashMap::new();
    let mut c = Canon { rep_group: Vec::with_capacity(m.groups.len()), rep_type: vec![0; m.types.len()] };
    for (g, group) in m.groups.iter().enumerate() {
        let (start, n) = (m.group_start[g], group.types().len() as u32);
        let mut key: Vec<u64> = vec![n as u64];
        for t in group.types() {
            let mut refs = Vec::new();
            type_refs(t, &mut |r| refs.push(r));
            key.push(1 << 60 | (t.is_final as u64) << 1 | t.supertype_idxs.len() as u64 | (t.composite_type.shared as u64) << 3);
            key.extend(refs.iter().map(|&r| if r >= start { 1 << 50 | (r - start) as u64 } else { c.rep_type[r as usize] as u64 }));
            let shape = |v: &wp::ValType| -> u64 {
                match v {
                    wp::ValType::I32 => 1, wp::ValType::I64 => 2, wp::ValType::F32 => 3, wp::ValType::F64 => 4, wp::ValType::V128 => 5,
                    wp::ValType::Ref(r) => {
                        let h = match r.heap_type() {
                            wp::HeapType::Concrete(_) => 100, wp::HeapType::Exact(_) => 101,
                            wp::HeapType::Abstract { shared, ty } => 200 + ty as u64 * 2 + shared as u64,
                        };
                        1000 + h * 2 + r.is_nullable() as u64
                    }
                }
            };
            let store = |f: &wp::FieldType| (match f.element_type { wp::StorageType::I8 => 6, wp::StorageType::I16 => 7, wp::StorageType::Val(v) => shape(&v) }) * 2 + f.mutable as u64;
            match &t.composite_type.inner {
                wp::CompositeInnerType::Func(f) => { key.push(2 << 60 | f.params().len() as u64); key.extend(f.params().iter().chain(f.results()).map(shape)); }
                wp::CompositeInnerType::Array(a) => { key.push(3 << 60); key.push(store(&a.0)); }
                wp::CompositeInnerType::Struct(s) => { key.push(4 << 60 | s.fields.len() as u64); key.extend(s.fields.iter().map(store)); }
                wp::CompositeInnerType::Cont(_) => unreachable!(),
            }
        }
        let rep = *known.entry(key).or_insert(g as u32);
        c.rep_group.push(rep);
        for i in 0..n { c.rep_type[(start + i) as usize] = m.group_start[rep as usize] + i; }
    }
    c
}

// ----------------------------------------------------------------------------------- writing a module

const NONE: u32 = u32::MAX;

/// What a function body mentions.
#[derive(Default, Clone)]
struct Uses { funcs: BTreeSet<u32>, refs: BTreeSet<u32>, reads: BTreeSet<u32>, writes: BTreeSet<u32>, types: BTreeSet<u32>, tags: bool, memory: bool, pinned: bool }
fn op_types(op: &wp::Operator, out: &mut dyn FnMut(u32)) {
    use wp::Operator::*;
    let bt = |b: &wp::BlockType, out: &mut dyn FnMut(u32)| match b { wp::BlockType::Empty => {}, wp::BlockType::Type(v) => val_refs(v, out), wp::BlockType::FuncType(i) => out(*i) };
    match op {
        Block { blockty } | Loop { blockty } | If { blockty } | Try { blockty } => bt(blockty, out),
        TryTable { try_table } => bt(&try_table.ty, out),
        CallIndirect { type_index, .. } | ReturnCallIndirect { type_index, .. } | CallRef { type_index } | ReturnCallRef { type_index } => out(*type_index),
        TypedSelect { ty } => val_refs(ty, out),
        TypedSelectMulti { tys } => for t in tys { val_refs(t, out) },
        RefNull { hty } | RefTestNonNull { hty } | RefTestNullable { hty } | RefCastNonNull { hty } | RefCastNullable { hty } => heap_refs(hty, out),
        BrOnCast { from_ref_type, to_ref_type, .. } | BrOnCastFail { from_ref_type, to_ref_type, .. } => { heap_refs(&from_ref_type.heap_type(), out); heap_refs(&to_ref_type.heap_type(), out); }
        StructNew { struct_type_index: i } | StructNewDefault { struct_type_index: i } | StructGet { struct_type_index: i, .. } | StructGetS { struct_type_index: i, .. }
        | StructGetU { struct_type_index: i, .. } | StructSet { struct_type_index: i, .. } | ArrayNew { array_type_index: i } | ArrayNewDefault { array_type_index: i }
        | ArrayNewFixed { array_type_index: i, .. } | ArrayGet { array_type_index: i } | ArrayGetS { array_type_index: i } | ArrayGetU { array_type_index: i }
        | ArraySet { array_type_index: i } | ArrayFill { array_type_index: i } => out(*i),
        ArrayCopy { array_type_index_dst, array_type_index_src } => { out(*array_type_index_dst); out(*array_type_index_src); }
        ArrayNewData { array_type_index: i, .. } | ArrayNewElem { array_type_index: i, .. } | ArrayInitData { array_type_index: i, .. } | ArrayInitElem { array_type_index: i, .. } => out(*i),
        _ => {}
    }
}
fn touches_memory(op: &wp::Operator) -> bool {
    use wp::Operator::*;
    matches!(op, I32Load { .. } | I64Load { .. } | F32Load { .. } | F64Load { .. } | I32Load8S { .. } | I32Load8U { .. } | I32Load16S { .. } | I32Load16U { .. }
        | I64Load8S { .. } | I64Load8U { .. } | I64Load16S { .. } | I64Load16U { .. } | I64Load32S { .. } | I64Load32U { .. } | I32Store { .. } | I64Store { .. } | F32Store { .. }
        | F64Store { .. } | I32Store8 { .. } | I32Store16 { .. } | I64Store8 { .. } | I64Store16 { .. } | I64Store32 { .. })
}
fn uses(body: &wp::FunctionBody) -> Res<Uses> {
    use wp::Operator::*;
    let mut u = Uses::default();
    for l in body.get_locals_reader()? { val_refs(&l?.1, &mut |t| { u.types.insert(t); }); }
    for op in body.get_operators_reader()? {
        let op = op?;
        match op {
            Call { function_index } | ReturnCall { function_index } => { u.funcs.insert(function_index); }
            RefFunc { function_index } => { u.funcs.insert(function_index); u.refs.insert(function_index); }
            GlobalGet { global_index } => { u.reads.insert(global_index); }
            GlobalSet { global_index } => { u.writes.insert(global_index); }
            Throw { .. } | TryTable { .. } | Catch { .. } => u.tags = true,
            // Segments cannot be shared between modules: such a function stays in the main module.
            ArrayNewData { .. } | ArrayNewElem { .. } | ArrayInitData { .. } | ArrayInitElem { .. } | MemoryInit { .. } | DataDrop { .. } | TableInit { .. } | ElemDrop { .. } => u.pinned = true,
            MemorySize { .. } | MemoryGrow { .. } | MemoryCopy { .. } | MemoryFill { .. } => u.memory = true,
            _ => {}
        }
        u.memory |= touches_memory(&op); op_types(&op, &mut |t| { u.types.insert(t); });
    }
    Ok(u)
}

fn main() -> Res<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(|a| a.as_str()) == Some("used") { return used(&args[1], &args[2..]); }
    let bytes = std::fs::read(&args[1])?;
    match args[0].as_str() {
        "stat" => stat(&Module::parse(&bytes)?),
        "instrument" => instrument(&bytes, &args[2], &args[3]),
        "split" => split::run(&bytes, &args[2], &args[3], &args[4], args.get(5).and_then(|a| a.parse().ok()).unwrap_or(512), args.iter().any(|a| a == "--names")),
        _ => Err("stat, instrument, used or split".into()),
    }
}

fn hash(name: &str) -> u32 { let h = name.bytes().fold(0x811c9dc5u32, |h, b| (h ^ b as u32).wrapping_mul(0x01000193)); (h >> 24 ^ h) & 0xff_ffff }
fn used(out: &str, recordings: &[String]) -> Res<()> {
    let mut all = BTreeSet::new(); let mut names = HashSet::new();
    for r in recordings { for n in std::fs::read_to_string(r)?.lines().filter(|n| !n.is_empty()) { all.insert(hash(n)); names.insert(n.to_string()); } }
    let (mut file, mut last) = (Vec::new(), 0);
    for h in &all { let mut d = h - last; last = *h; while d > 127 { file.push(d as u8 | 128); d >>= 7; } file.push(d as u8); }
    std::fs::write(out, &file)?; println!("{} functions from {} recordings: {} bytes", names.len(), recordings.len(), file.len());
    Ok(())
}
fn read_used(file: &str) -> Res<HashSet<u32>> {
    let (mut set, mut h, mut d, mut shift) = (HashSet::new(), 0u32, 0u32, 0);
    for b in std::fs::read(file)? { d |= ((b & 127) as u32) << shift; if b & 128 != 0 { shift += 7; } else { h += d; set.insert(h); d = 0; shift = 0; } }
    Ok(set)
}

fn stat(m: &Module) -> Res<()> {
    let c = canonical(m);
    let unique: HashSet<u32> = c.rep_group.iter().copied().collect();
    println!("types {} in {} groups, different groups {}, types in those {}", m.types.len(), m.groups.len(), unique.len(), unique.iter().map(|&g| m.groups[g as usize].types().len()).sum::<usize>());
    println!("functions {} imported, {} defined, {} bytes; globals {} imported, {} defined; tables {}, tags {}, elements {}, data {}", m.imported_funcs, m.bodies.len(),
        m.bodies.iter().map(|b| b.range().end - b.range().start).sum::<u64>(), m.imported_globals, m.globals.len(), m.tables.len(), m.tags.len(), m.elements.len(), m.data.len());
    let mut sizes: Vec<usize> = unique.iter().map(|&g| m.groups[g as usize].types().len()).collect(); sizes.sort_by_key(|&n| std::cmp::Reverse(n));
    println!("largest type groups {:?}", &sizes[..sizes.len().min(12)]);
    let mut by: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for f in m.imported_funcs..m.func_types.len() as u32 {
        let class = class_of(&m.names[f as usize]); let p: Vec<&str> = class.split('.').collect();
        let e = by.entry(p[..p.len().saturating_sub(1).min(4)].join(".")).or_default(); e.0 += 1; e.1 += m.size(f);
    }
    let mut v: Vec<_> = by.into_iter().collect(); v.sort_by_key(|x| std::cmp::Reverse(x.1 .1));
    for (p, (n, b)) in v.into_iter().take(60) { println!("  {b:>9} bytes {n:>7} functions  {p}"); }
    Ok(())
}

/// Puts a "was called" mark at the start of every function: an i8 array in a global of its own.
fn instrument(bytes: &[u8], out: &str, names: &str) -> Res<()> {
    let m = Module::parse(bytes)?;
    let (ty, global) = (m.types.len() as u32, m.global_types.len() as u32);
    let n = m.bodies.len() as u32;
    let mut parser = wp::Parser::new(0); parser.set_features(wp::WasmFeatures::all());
    let mut w = we::Module::new();
    let mut id = we::reencode::RoundtripReencoder;
    let array = we::SubType { is_final: true, supertype_idxs: vec![].into(), composite_type: we::CompositeType { inner: we::CompositeInnerType::Array(we::ArrayType(we::FieldType { element_type: we::StorageType::I8, mutable: true })), shared: false, descriptor: None, describes: None } };
    for payload in parser.parse_all(bytes) {
        match payload? {
            wp::Payload::TypeSection(r) => {
                let mut s = we::TypeSection::new(); id.parse_type_section(&mut s, r)?;
                s.ty().subtype(&array);
                s.ty().func_type(&we::FuncType::new([we::ValType::I32], [we::ValType::I32]));
                w.section(&s);
            }
            wp::Payload::FunctionSection(r) => { let mut s = we::FunctionSection::new(); id.parse_function_section(&mut s, r)?; s.function(ty + 1); w.section(&s); }
            wp::Payload::GlobalSection(r) => {
                let mut s = we::GlobalSection::new(); id.parse_global_section(&mut s, r)?;
                s.global(we::GlobalType { val_type: we::ValType::Ref(we::RefType { nullable: false, heap_type: we::HeapType::Concrete(ty) }), mutable: false, shared: false },
                    &we::ConstExpr::extended([we::Instruction::I32Const(n as i32), we::Instruction::ArrayNewDefault(ty)]));
                w.section(&s);
            }
            wp::Payload::ExportSection(r) => { let mut s = we::ExportSection::new(); id.parse_export_section(&mut s, r)?; s.export("__called", we::ExportKind::Func, m.func_types.len() as u32); w.section(&s); }
            wp::Payload::CodeSectionStart { .. } => {
                let mut s = we::CodeSection::new();
                for (i, b) in m.bodies.iter().enumerate() {
                    let r = b.range(); let at = b.get_operators_reader()?.original_position();
                    let mut f = bytes[r.start as usize..at as usize].to_vec();
                    use we::Encode;
                    for ins in [we::Instruction::GlobalGet(global), we::Instruction::I32Const(i as i32), we::Instruction::I32Const(1), we::Instruction::ArraySet(ty)] { ins.encode(&mut f); }
                    f.extend_from_slice(&bytes[at as usize..r.end as usize]);
                    s.raw(&f);
                }
                let mut f = we::Function::new([]);
                f.instructions().global_get(global).local_get(0).array_get_u(ty).end();
                s.function(&f); w.section(&s);
            }
            wp::Payload::CodeSectionEntry(_) | wp::Payload::Version { .. } | wp::Payload::End(_) => {}
            other => if let Some((id, range)) = other.as_section() { w.section(&we::RawSection { id, data: &bytes[range.start as usize..range.end as usize] }); }
        }
    }
    std::fs::write(out, w.finish())?;
    let mut f = std::io::BufWriter::new(std::fs::File::create(names)?);
    for i in 0..n { writeln!(f, "{}", m.names[(m.imported_funcs + i) as usize])?; }
    println!("instrumented {n} functions");
    Ok(())
}
mod split;
