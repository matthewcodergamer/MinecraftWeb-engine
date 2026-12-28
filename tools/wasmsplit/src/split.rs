//! The splitting itself; see main.rs for what comes out of it.
use super::*;
use we::Instruction as I;

/// How values of a global travel between modules: one accessor type per kind.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Debug)]
enum Kind { I32, I64, F32, F64, Any, Func, Extern, Exn }
impl Kind {
    fn val(self) -> we::ValType {
        let r = |ty| we::ValType::Ref(we::RefType { nullable: true, heap_type: we::HeapType::Abstract { shared: false, ty } });
        match self {
            Kind::I32 => we::ValType::I32, Kind::I64 => we::ValType::I64, Kind::F32 => we::ValType::F32, Kind::F64 => we::ValType::F64,
            Kind::Any => r(we::AbstractHeapType::Any), Kind::Func => r(we::AbstractHeapType::Func), Kind::Extern => r(we::AbstractHeapType::Extern), Kind::Exn => r(we::AbstractHeapType::Exn),
        }
    }
    fn letter(self) -> char { match self { Kind::I32 => 'i', Kind::I64 => 'l', Kind::F32 => 'f', Kind::F64 => 'd', Kind::Any => 'a', Kind::Func => 'p', Kind::Extern => 'x', Kind::Exn => 'e' } }
}
const CHUNK: usize = 128;

struct Split<'a> {
    m: Module<'a>,
    canon: Canon,
    uses: Vec<Uses>,
    package: Vec<u32>, // of each function; NONE = stays in the main module
    slot: Vec<u32>,    // of a packaged function that something outside its package mentions
    slots: u32,
}

impl<'a> Split<'a> {
    fn first(&self) -> u32 { self.m.imported_funcs }
    fn uses(&self, f: u32) -> &Uses { &self.uses[(f - self.first()) as usize] }
    fn kind(&self, g: u32) -> Kind {
        match self.m.global_types[g as usize].content_type {
            wp::ValType::I32 => Kind::I32, wp::ValType::I64 => Kind::I64, wp::ValType::F32 => Kind::F32, wp::ValType::F64 => Kind::F64, wp::ValType::V128 => panic!("v128 global"),
            wp::ValType::Ref(r) => match r.heap_type() {
                wp::HeapType::Abstract { ty, .. } => match ty {
                    wp::AbstractHeapType::Func | wp::AbstractHeapType::NoFunc => Kind::Func,
                    wp::AbstractHeapType::Extern | wp::AbstractHeapType::NoExtern => Kind::Extern,
                    wp::AbstractHeapType::Exn | wp::AbstractHeapType::NoExn => Kind::Exn,
                    _ => Kind::Any,
                },
                h => {
                    let mut t = 0; heap_refs(&h, &mut |i| t = i);
                    if matches!(self.m.types[t as usize].composite_type.inner, wp::CompositeInnerType::Func(_)) { Kind::Func } else { Kind::Any }
                }
            },
        }
    }
    fn is_top(&self, g: u32) -> bool {
        match self.m.global_types[g as usize].content_type {
            wp::ValType::Ref(r) => r.is_nullable() && matches!(r.heap_type(), wp::HeapType::Abstract { ty: wp::AbstractHeapType::Any | wp::AbstractHeapType::Func | wp::AbstractHeapType::Extern | wp::AbstractHeapType::Exn, .. }),
            _ => true,
        }
    }
    /// The type groups that these types need, in the original order, each different group once.
    fn closure(&self, types: impl IntoIterator<Item = u32>, have: &mut BTreeSet<u32>) {
        let mut todo: Vec<u32> = types.into_iter().map(|t| self.group(t)).collect();
        while let Some(g) = todo.pop() {
            if !have.insert(g) { continue; }
            for t in self.m.groups[g as usize].types() { type_refs(t, &mut |r| { let r = self.group(r); if !have.contains(&r) { todo.push(r) } }); }
        }
    }
    fn group(&self, t: u32) -> u32 { self.m.group_of[self.canon.rep_type[t as usize] as usize] }
}

/// The type section of a module that is being written.
struct Types { map: HashMap<u32, u32>, count: u32, groups: u32, section: we::TypeSection }
impl Types {
    fn new() -> Types { Types { map: HashMap::new(), count: 0, groups: 0, section: we::TypeSection::new() } }
    fn add(&mut self, s: &Split, group: u32) -> Res<()> {
        let g = &s.m.groups[group as usize]; let start = s.m.group_start[group as usize];
        for i in 0..g.types().len() as u32 { self.map.insert(start + i, self.count + i); }
        self.count += g.types().len() as u32; self.groups += 1;
        let mut map = TypeMap { rep: &s.canon.rep_type, map: &self.map };
        map.parse_recursive_type_group(self.section.ty(), g.clone())?;
        Ok(())
    }
    fn func(&mut self, params: Vec<we::ValType>, results: Vec<we::ValType>) -> u32 {
        self.section.ty().func_type(&we::FuncType::new(params, results)); self.count += 1; self.groups += 1; self.count - 1
    }
}
struct TypeMap<'x> { rep: &'x [u32], map: &'x HashMap<u32, u32> }
impl Reencode for TypeMap<'_> {
    type Error = std::convert::Infallible;
    fn type_index(&mut self, t: u32) -> Result<u32, ReError> { Ok(*self.map.get(&self.rep[t as usize]).unwrap_or_else(|| panic!("type {t} is missing"))) }
}

/// Copies code into another module.
struct Copy<'x> {
    types: TypeMap<'x>,
    funcs: &'x HashMap<u32, u32>,
    globals: Option<&'x PackGlobals>, // None: the same globals
}
#[derive(Default)]
struct PackGlobals { copies: HashMap<u32, (u32, bool)>, get: HashMap<u32, (u32, u32, Option<we::RefType>)>, set: HashMap<u32, (u32, u32)> }
impl Reencode for Copy<'_> {
    type Error = std::convert::Infallible;
    fn type_index(&mut self, t: u32) -> Result<u32, ReError> { self.types.type_index(t) }
    fn function_index(&mut self, f: u32) -> Result<u32, ReError> { Ok(*self.funcs.get(&f).unwrap_or_else(|| panic!("function {f} is missing"))) }
}
impl Copy<'_> {
    fn body(&mut self, b: &wp::FunctionBody) -> Res<we::Function> {
        let mut locals = Vec::new();
        for l in b.get_locals_reader()? { let (n, t) = l?; locals.push((n, self.val_type(t)?)); }
        let mut f = we::Function::new(locals);
        for op in b.get_operators_reader()? {
            let op = op?;
            match (&op, self.globals) {
                (wp::Operator::GlobalGet { global_index: g }, Some(p)) => if let Some(&(copy, nonnull)) = p.copies.get(g) {
                    f.instruction(&I::GlobalGet(copy)); if nonnull { f.instruction(&I::RefAsNonNull); }
                } else {
                    let (func, i, cast) = p.get[g];
                    f.instruction(&I::I32Const(i as i32)); f.instruction(&I::Call(func));
                    if let Some(r) = cast { f.instruction(&if r.nullable { I::RefCastNullable(r.heap_type) } else { I::RefCastNonNull(r.heap_type) }); }
                },
                (wp::Operator::GlobalSet { global_index: g }, Some(p)) => { let (func, i) = p.set[g]; f.instruction(&I::I32Const(i as i32)); f.instruction(&I::Call(func)); }
                _ => { let i = self.instruction(op)?; f.instruction(&i); }
            }
        }
        Ok(f)
    }
}

/// `load the package if its slot is empty, then call through the slot`
fn stand_in(params: usize, slot: u32, package: u32, table: u32, load: u32, ty: u32) -> we::Function {
    let mut f = we::Function::new([]);
    f.instruction(&I::I32Const(slot as i32)); f.instruction(&I::TableGet(table)); f.instruction(&I::RefIsNull);
    f.instruction(&I::If(we::BlockType::Empty)); f.instruction(&I::I32Const(package as i32)); f.instruction(&I::Call(load)); f.instruction(&I::End);
    for p in 0..params { f.instruction(&I::LocalGet(p as u32)); }
    f.instruction(&I::I32Const(slot as i32)); f.instruction(&I::CallIndirect { type_index: ty, table_index: table }); f.instruction(&I::End);
    f
}

/// A function that does one of up to CHUNK things, chosen by its last parameter.
fn chooser(n: usize, selector: u32, mut leaf: impl FnMut(usize, &mut we::Function)) -> we::Function {
    let mut f = we::Function::new([]);
    for _ in 0..n { f.instruction(&I::Block(we::BlockType::Empty)); }
    let t: Vec<u32> = (0..n as u32).collect();
    f.instruction(&I::LocalGet(selector)); f.instruction(&I::BrTable(t[..n - 1].into(), n as u32 - 1));
    for i in 0..n { f.instruction(&I::End); leaf(i, &mut f); f.instruction(&I::Return); }
    f.instruction(&I::Unreachable); f.instruction(&I::End);
    f
}

pub fn run(bytes: &[u8], hot_list: &str, out: &str, out_packages: &str, package_kb: usize, names: bool) -> Res<()> {
    let m = Module::parse(bytes)?;
    let canon = canonical(&m);
    let n = m.func_types.len() as u32; let first = m.imported_funcs;
    let uses: Vec<Uses> = m.bodies.iter().map(uses).collect::<Res<_>>()?;
    let mut s = Split { canon, uses, package: vec![NONE; n as usize], slot: vec![NONE; n as usize], slots: 0, m };

    // ---- which functions stay
    let wanted: HashSet<String> = std::fs::read_to_string(hot_list)?.lines().map(str::to_string).collect();
    let mut hot = vec![false; n as usize];
    for f in 0..first { hot[f as usize] = true; }
    for f in first..n { if wanted.contains(&s.m.names[f as usize]) || s.uses(f).pinned { hot[f as usize] = true; } }
    if let Some(f) = s.m.start { hot[f as usize] = true; }
    for e in &s.m.exports { if e.kind == wp::ExternalKind::Func { hot[e.index as usize] = true; } }
    let recorded = hot.iter().filter(|&&h| h).count();
    // What the main module's statics mention at the start.
    let mut from_globals = BTreeSet::new(); let mut global_types = BTreeSet::new();
    for g in &s.m.globals {
        val_refs(&g.ty.content_type, &mut |t| { global_types.insert(t); });
        for op in g.init_expr.get_operators_reader() { let op = op?; if let wp::Operator::RefFunc { function_index } = op { from_globals.insert(function_index); } op_types(&op, &mut |t| { global_types.insert(t); }); }
    }
    // A function not larger than its stand-in stays when all it calls stays.
    loop {
        let mut more = 0; let mut mentioned: HashSet<u32> = from_globals.iter().copied().collect();
        for f in first..n { if hot[f as usize] { mentioned.extend(s.uses(f).funcs.iter()); } }
        for f in first..n { if !hot[f as usize] && mentioned.contains(&f) && s.m.size(f) <= 28 && s.uses(f).funcs.iter().all(|&c| hot[c as usize]) { hot[f as usize] = true; more += 1; } }
        if more == 0 { break; }
    }

    // ---- packages: whole classes, neighbours in name together
    let mut cold: Vec<u32> = (first..n).filter(|&f| !hot[f as usize]).collect();
    cold.sort_by(|&a, &b| { let (x, y) = (class_of(&s.m.names[a as usize]), class_of(&s.m.names[b as usize])); let p = |c: &str| c.rfind('.').map_or(0, |i| i); (&x[..p(x)], x, a).cmp(&(&y[..p(y)], y, b)) });
    let mut packages: Vec<Vec<u32>> = Vec::new(); let mut size = usize::MAX; let mut class = String::new();
    for f in cold {
        let c = class_of(&s.m.names[f as usize]);
        if size >= package_kb * 1024 && c != class || size >= package_kb * 2048 { packages.push(Vec::new()); size = 0; }
        class = c.to_string(); size += s.m.size(f); s.package[f as usize] = packages.len() as u32 - 1; packages.last_mut().unwrap().push(f);
    }

    // ---- slots for functions that are mentioned from outside their package
    let mut outside: Vec<bool> = vec![false; n as usize]; let mut main_mentions: BTreeSet<u32> = from_globals.clone();
    for f in first..n {
        let p = s.package[f as usize];
        for &c in &s.uses(f).funcs { if s.package[c as usize] != p { if p == NONE { main_mentions.insert(c); } if s.package[c as usize] != NONE { outside[c as usize] = true; } } }
    }
    for &f in &from_globals { if s.package[f as usize] != NONE { outside[f as usize] = true; } }
    let mut bases = Vec::new();
    for p in &packages { bases.push(s.slots); for &f in p { if outside[f as usize] { s.slot[f as usize] = s.slots; s.slots += 1; } } }

    // ---- what the packages need of the main module
    let mut given: BTreeSet<u32> = BTreeSet::new(); let mut reads: BTreeSet<u32> = BTreeSet::new(); let mut writes: BTreeSet<u32> = BTreeSet::new();
    for p in &packages { for &f in p {
        let u = s.uses(f);
        given.extend(u.funcs.iter().filter(|&&c| c >= first && s.package[c as usize] == NONE)); reads.extend(&u.reads); writes.extend(&u.writes);
    } }
    let given: Vec<u32> = given.into_iter().collect(); let given_at: HashMap<u32, u32> = given.iter().enumerate().map(|(i, &f)| (f, i as u32)).collect();
    let group = |set: &BTreeSet<u32>| { let mut by: BTreeMap<Kind, Vec<u32>> = BTreeMap::new(); for &g in set { by.entry(s.kind(g)).or_default().push(g); } by };
    let (getters, setters) = (group(&reads), group(&writes));
    let place = |by: &BTreeMap<Kind, Vec<u32>>| -> HashMap<u32, (Kind, u32)> { by.iter().flat_map(|(&k, v)| v.iter().enumerate().map(move |(i, &g)| (g, (k, i as u32)))).collect() };
    let (getter_at, setter_at) = (place(&getters), place(&setters));

    // ================================================================= the main module
    let stubs: Vec<u32> = main_mentions.iter().copied().filter(|&f| s.package[f as usize] != NONE).collect();
    let stays: Vec<u32> = (first..n).filter(|&f| s.package[f as usize] == NONE).collect();
    let mut need: BTreeSet<u32> = global_types.clone();
    for &f in &stays { need.extend(&s.uses(f).types); }
    for f in (0..first).chain(stays.iter().copied()).chain(stubs.iter().copied()) { need.insert(s.m.func_types[f as usize]); }
    for t in &s.m.tags { need.insert(t.func_type_idx); }
    let mut groups = BTreeSet::new(); s.closure(need, &mut groups);
    let mut types = Types::new(); for &g in &groups { types.add(&s, g)?; }
    let t_load = types.func(vec![we::ValType::I32], vec![]);
    let t_ref = types.func(vec![we::ValType::I32], vec![Kind::Func.val()]);
    let t_get: HashMap<Kind, u32> = getters.keys().map(|&k| (k, types.func(vec![we::ValType::I32], vec![k.val()]))).collect();
    let t_set: HashMap<Kind, u32> = setters.keys().map(|&k| (k, types.func(vec![k.val(), we::ValType::I32], vec![]))).collect();

    let ty = |types: &Types, t: u32| types.map[&s.canon.rep_type[t as usize]];
    let mut funcs: HashMap<u32, u32> = (0..first).map(|f| (f, f)).collect();
    let load = first; // one more import, after the original ones
    let mut next = first + 1;
    let mut func_section = we::FunctionSection::new(); let mut code = we::CodeSection::new(); let mut exports = we::ExportSection::new(); let mut name_map = we::NameMap::new();
    for &f in stays.iter().chain(&stubs) { funcs.insert(f, next); func_section.function(ty(&types, s.m.func_types[f as usize])); if names { name_map.append(next, &s.m.names[f as usize]); } next += 1; }
    let mut copy = Copy { types: TypeMap { rep: &s.canon.rep_type, map: &types.map }, funcs: &funcs, globals: None };
    for &f in &stays { code.function(&copy.body(s.m.body(f))?); }
    let params = |f: u32| match &s.m.types[s.m.func_types[f as usize] as usize].composite_type.inner { wp::CompositeInnerType::Func(t) => t.params().len(), _ => unreachable!() };
    for &f in &stubs { code.function(&stand_in(params(f), s.slot[f as usize], s.package[f as usize], 0, load, ty(&types, s.m.func_types[f as usize]))); }
    for (i, c) in given.chunks(CHUNK).enumerate() {
        code.function(&chooser(c.len(), 0, |k, out| { out.instruction(&I::RefFunc(funcs[&c[k]])); }));
        func_section.function(t_ref); exports.export(&format!("f{i}"), we::ExportKind::Func, next); next += 1;
    }
    for (k, v) in &getters { for (i, c) in v.chunks(CHUNK).enumerate() {
        code.function(&chooser(c.len(), 0, |k, out| { out.instruction(&I::GlobalGet(c[k])); }));
        func_section.function(t_get[k]); exports.export(&format!("g{}{i}", k.letter()), we::ExportKind::Func, next); next += 1;
    } }
    for (k, v) in &setters { for (i, c) in v.chunks(CHUNK).enumerate() {
        let casts: Vec<Option<we::RefType>> = c.iter().map(|&g| match s.m.global_types[g as usize].content_type { wp::ValType::Ref(r) if !s.is_top(g) => Some(copy.ref_type(r)), _ => None }.transpose()).collect::<Result<_, _>>()?;
        code.function(&chooser(c.len(), 1, |k, out| {
            out.instruction(&I::LocalGet(0));
            if let Some(r) = casts[k] { out.instruction(&if r.nullable { I::RefCastNullable(r.heap_type) } else { I::RefCastNonNull(r.heap_type) }); }
            out.instruction(&I::GlobalSet(c[k]));
        }));
        func_section.function(t_set[k]); exports.export(&format!("s{}{i}", k.letter()), we::ExportKind::Func, next); next += 1;
    } }
    for e in &s.m.exports { exports.export(e.name, copy.export_kind(e.kind)?, if e.kind == wp::ExternalKind::Func { funcs[&e.index] } else { e.index }); }
    exports.export("split.table", we::ExportKind::Table, 0);
    // The start function may already need a package, and a package needs the exports: JavaScript calls it.
    if let Some(f) = s.m.start { exports.export("split.start", we::ExportKind::Func, funcs[&f]); }

    let mut w = we::Module::new();
    w.section(&types.section);
    let mut imports = we::ImportSection::new();
    for i in &s.m.imports { imports.import(i.module, i.name, copy.entity_type(i.ty)?); }
    imports.import("split", "load", we::EntityType::Function(t_load));
    w.section(&imports); w.section(&func_section);
    let mut tables = we::TableSection::new();
    if !s.m.tables.is_empty() || s.m.imported_tables > 0 { return Err("the module already has a table".into()); }
    tables.table(we::TableType { element_type: we::RefType::FUNCREF, table64: false, minimum: s.slots as u64, maximum: Some(s.slots as u64), shared: false });
    w.section(&tables);
    let mut tags = we::TagSection::new(); for t in &s.m.tags[s.m.imported_tags as usize..] { tags.tag(copy.tag_type(*t)?); } w.section(&tags);
    let mut globals = we::GlobalSection::new(); for g in &s.m.globals { copy.parse_global(&mut globals, g.clone())?; } w.section(&globals);
    w.section(&exports);
    // Every function that the code takes a reference to has to be declared.
    let mut declared: BTreeSet<u32> = given.iter().map(|f| funcs[f]).collect();
    for &f in &stays { declared.extend(s.uses(f).refs.iter().map(|c| funcs[c])); }
    let mut elements = we::ElementSection::new(); let list: Vec<u32> = declared.into_iter().collect(); elements.declared(we::Elements::Functions(list.as_slice().into())); w.section(&elements);
    if s.m.data_count.is_some() { w.section(&we::DataCountSection { count: s.m.data.len() as u32 }); }
    w.section(&code);
    let mut data = we::DataSection::new(); for d in &s.m.data { copy.parse_data(&mut data, d.clone())?; } w.section(&data);
    for (name, content) in &s.m.customs { if *name != "name" { w.section(&we::CustomSection { name: (*name).into(), data: (*content).into() }); } }
    if names { let mut sec = we::NameSection::new(); sec.functions(&name_map); w.section(&sec); }
    let main_bytes = w.finish(); std::fs::write(out, &main_bytes)?;

    // ================================================================= the packages
    // Nearly every package needs the one huge type group; it and what it needs are written once, in front.
    let huge = (0..s.m.groups.len() as u32).max_by_key(|&g| s.m.groups[g as usize].types().len()).unwrap();
    let mut shared = BTreeSet::new(); s.closure([s.m.group_start[huge as usize]], &mut shared);
    let mut front = Types::new(); for &g in &shared { front.add(&s, g)?; }
    let raw = |t: &Types| -> Vec<u8> { use we::Encode; let mut v = Vec::new(); t.section.encode(&mut v); let (_, a) = leb(&v); let (_, b) = leb(&v[a..]); v[a + b..].to_vec() };
    let front_bytes = raw(&front);
    let mut file: Vec<u8> = Vec::new(); let put = |f: &mut Vec<u8>, v: usize| f.extend_from_slice(&(v as u32).to_le_bytes());
    put(&mut file, packages.len()); put(&mut file, front.groups as usize); let mut blobs: Vec<(u32, Vec<u8>, usize)> = Vec::new();
    let mut raw_total = 0;
    for (index, members) in packages.iter().enumerate() {
        let mut need: BTreeSet<u32> = BTreeSet::new(); let (mut r, mut wr, mut called, mut refs, mut memory, mut tag) = (BTreeSet::new(), BTreeSet::new(), BTreeSet::new(), BTreeSet::new(), false, false);
        for &f in members { let u = s.uses(f); need.extend(&u.types); need.insert(s.m.func_types[f as usize]); r.extend(&u.reads); wr.extend(&u.writes); called.extend(&u.funcs); refs.extend(&u.refs); memory |= u.memory; tag |= u.tags; }
        for &c in &called { need.insert(s.m.func_types[c as usize]); }
        for &g in &r { val_refs(&s.m.global_types[g as usize].content_type, &mut |t| { need.insert(t); }); }
        if tag { for t in &s.m.tags { need.insert(t.func_type_idx); } }
        let mut groups = BTreeSet::new(); s.closure(need, &mut groups);
        let mut types = Types { map: front.map.clone(), count: front.count, groups: 0, section: we::TypeSection::new() };
        for g in groups.difference(&shared) { types.add(&s, *g)?; }
        let t_load = types.func(vec![we::ValType::I32], vec![]); let t_start = types.func(vec![], vec![]);
        let kinds = |set: &BTreeSet<u32>| set.iter().map(|&g| s.kind(g)).collect::<BTreeSet<_>>();
        let t_get: HashMap<Kind, u32> = kinds(&r).into_iter().map(|k| (k, types.func(vec![we::ValType::I32], vec![k.val()]))).collect();
        let t_set: HashMap<Kind, u32> = kinds(&wr).into_iter().map(|k| (k, types.func(vec![k.val(), we::ValType::I32], vec![]))).collect();
        let ty = |t: u32| types.map[&s.canon.rep_type[t as usize]];
        let mut map = TypeMap { rep: &s.canon.rep_type, map: &types.map };

        let mut imports = we::ImportSection::new(); let mut funcs: HashMap<u32, u32> = HashMap::new(); let mut next = 0;
        for i in &s.m.imports { if matches!(i.ty, wp::TypeRef::Memory(_)) && memory { imports.import(i.module, i.name, map.entity_type(i.ty)?); } }
        imports.import("split", "table", we::TableType { element_type: we::RefType::FUNCREF, table64: false, minimum: s.slots as u64, maximum: Some(s.slots as u64), shared: false });
        if tag { for t in &s.m.tags { imports.import("split", "tag", map.tag_type(*t)?); } }
        let mut original: Vec<&wp::Import> = s.m.imports.iter().filter(|i| matches!(i.ty, wp::TypeRef::Func(_))).collect(); original.truncate(first as usize);
        for &c in &called {
            if s.package[c as usize] != NONE { continue; }
            let t = we::EntityType::Function(ty(s.m.func_types[c as usize]));
            if c < first { imports.import(original[c as usize].module, original[c as usize].name, t); } else { imports.import("f", &given_at[&c].to_string(), t); }
            funcs.insert(c, next); next += 1;
        }
        let load = next; imports.import("split", "load", we::EntityType::Function(t_load)); next += 1;
        let mut pg = PackGlobals::default(); let mut chunks: BTreeMap<(char, Kind, u32), u32> = BTreeMap::new();
        for (letter, set, at) in [('g', &r, &getter_at), ('s', &wr, &setter_at)] { for &g in set {
            let (k, i) = at[&g];
            let func = *chunks.entry((letter, k, i / CHUNK as u32)).or_insert_with(|| { imports.import("a", &format!("{letter}{}{}", k.letter(), i / CHUNK as u32), we::EntityType::Function(if letter == 'g' { t_get[&k] } else { t_set[&k] })); next += 1; next - 1 });
            let i = i % CHUNK as u32;
            if letter == 's' { pg.set.insert(g, (func, i)); continue; }
            let cast = match s.m.global_types[g as usize].content_type { wp::ValType::Ref(r) if !s.is_top(g) => Some(map.ref_type(r)?), _ => None };
            pg.get.insert(g, (func, i, cast));
        } }
        let mut func_section = we::FunctionSection::new(); let mut name_map = we::NameMap::new();
        let local_stubs: Vec<u32> = called.iter().copied().filter(|&c| s.package[c as usize] != NONE && s.package[c as usize] != index as u32).collect();
        for &f in members.iter().chain(&local_stubs) { funcs.insert(f, next); func_section.function(ty(s.m.func_types[f as usize])); if names { name_map.append(next, &s.m.names[f as usize]); } next += 1; }
        // Statics that never change are copied when the package loads.
        let mut globals = we::GlobalSection::new(); let mut fill = we::Function::new([]); let mut copies = 0;
        for &g in &r {
            let t = s.m.global_types[g as usize]; if t.mutable { continue; }
            let (func, i, cast) = pg.get[&g]; let mut v = map.val_type(t.content_type)?; let mut nonnull = false;
            fill.instruction(&I::I32Const(i as i32)); fill.instruction(&I::Call(func));
            if let Some(c) = cast { fill.instruction(&if c.nullable { I::RefCastNullable(c.heap_type) } else { I::RefCastNonNull(c.heap_type) }); }
            fill.instruction(&I::GlobalSet(copies));
            if let we::ValType::Ref(x) = &mut v { nonnull = !x.nullable; x.nullable = true; }
            let init = match v { we::ValType::I32 => we::ConstExpr::i32_const(0), we::ValType::I64 => we::ConstExpr::i64_const(0), we::ValType::F32 => we::ConstExpr::f32_const(0f32.into()), we::ValType::F64 => we::ConstExpr::f64_const(0f64.into()), we::ValType::Ref(x) => we::ConstExpr::ref_null(x.heap_type), _ => unreachable!() };
            globals.global(we::GlobalType { val_type: v, mutable: true, shared: false }, &init);
            pg.copies.insert(g, (copies, nonnull)); copies += 1;
        }
        fill.instruction(&I::End); func_section.function(t_start); let start = next;
        let mut code = we::CodeSection::new();
        let mut copy = Copy { types: TypeMap { rep: &s.canon.rep_type, map: &types.map }, funcs: &funcs, globals: Some(&pg) };
        for &f in members { code.function(&copy.body(s.m.body(f))?); }
        for &f in &local_stubs { code.function(&stand_in(params(f), s.slot[f as usize], s.package[f as usize], 0, load, ty(s.m.func_types[f as usize]))); }
        code.function(&fill);
        let mut elements = we::ElementSection::new();
        let fills: Vec<u32> = members.iter().filter(|&&f| s.slot[f as usize] != NONE).map(|f| funcs[f]).collect();
        if !fills.is_empty() { elements.active(Some(0), &we::ConstExpr::i32_const(bases[index] as i32), we::Elements::Functions(fills.as_slice().into())); }
        let declared: Vec<u32> = refs.iter().map(|f| funcs[f]).collect::<BTreeSet<_>>().into_iter().collect();
        elements.declared(we::Elements::Functions(declared.as_slice().into()));

        let mut tail = we::Module::new();
        tail.section(&imports); tail.section(&func_section); tail.section(&globals); tail.section(&we::StartSection { function_index: start }); tail.section(&elements); tail.section(&code);
        if names { let mut sec = we::NameSection::new(); sec.functions(&name_map); tail.section(&sec); }
        let mut blob = raw(&types); let own = blob.len(); blob.extend_from_slice(&tail.finish()[8..]);
        raw_total += blob.len() + front_bytes.len(); blobs.push((types.groups, blob, own));
    }
    // File: package count, groups in the shared types, then a table (offset, packed size, size, own type bytes, own groups)
    // for the shared types and every package, then their bytes, each compressed by itself (raw deflate).
    let mut table = Vec::new(); let mut body = Vec::new(); let at = 8 + (packages.len() + 1) * 20;
    for (groups, blob, own) in std::iter::once((front.groups, front_bytes.clone(), front_bytes.len())).chain(blobs) {
        let z = miniz_oxide::deflate::compress_to_vec(&blob, 9);
        for v in [at + body.len(), z.len(), blob.len(), own, groups as usize] { put(&mut table, v); }
        body.extend_from_slice(&z);
    }
    file.extend(table); file.extend(body); std::fs::write(out_packages, &file)?;

    println!("functions: {} of {} stay ({recorded} recorded or needed), {} stand-ins, {} given to packages, {} slots", stays.len(), n - first, stubs.len(), given.len(), s.slots);
    println!("statics: {} read and {} written by packages", reads.len(), writes.len());
    println!("types: {} of {} in the main module, {} shared by the packages", types_count(&groups, &s), s.m.types.len(), front.count);
    println!("main module {} bytes (was {}), {} packages: {} bytes unpacked, {} in the file", main_bytes.len(), bytes.len(), packages.len(), raw_total, file.len());
    Ok(())
}
fn types_count(groups: &BTreeSet<u32>, s: &Split) -> usize { groups.iter().map(|&g| s.m.groups[g as usize].types().len()).sum() }
fn leb(b: &[u8]) -> (u64, usize) { let (mut v, mut i) = (0u64, 0); loop { v |= ((b[i] & 127) as u64) << (7 * i); i += 1; if b[i - 1] & 128 == 0 { return (v, i); } } }
