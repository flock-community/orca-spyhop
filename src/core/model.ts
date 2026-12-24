// @ts-nocheck -- ported as-is from the tested gen-mr-viz.mjs generator; typed at its boundary below.
// Builds the review model for one diff range (base...head) of a Git repository. Read-only: it only
// runs `git merge-base/diff/show/ls-tree` on SHAs through the injected runner and never changes Git.
import path from 'node:path'
import type { BuildInput, ReviewModel } from './types.ts'
import { classify, FRONTEND } from './layout.ts'
import { DEFAULT_TAG_RULES, tagFile } from './tags.ts'

export const MODEL_VERSION = 5

/** Builds the model. `input.git(args)` runs git in the repo and returns stdout (throws on failure). */
export function buildModel(input: BuildInput): ReviewModel {
  const { ts, base, head } = input
  const git = (...args) => input.git(args)
  const tryGit = (...args) => {
    try {
      return git(...args)
    } catch {
      return null
    }
  }
  const mergeBase = git('merge-base', base, head).trim()
  const shortstat = git('diff', '--shortstat', '-M', `${base}...${head}`).trim()

  // ---------- files ----------
  const nameStatus = git('diff', '--name-status', '-M', `${base}...${head}`).trim().split('\n').filter(Boolean)
  const numstat = git('diff', '--numstat', '-M', `${base}...${head}`).trim().split('\n').filter(Boolean)
  const files = nameStatus.map((line, i) => {
    const parts = line.split('\t')
    const st = parts[0][0]
    const oldPath = st === 'R' || st === 'C' ? parts[1] : st === 'A' ? null : parts[1]
    const newPath = st === 'R' || st === 'C' ? parts[2] : st === 'D' ? null : parts[1]
    const ns = numstat[i].split('\t')
    return {
      id: `f${i}`,
      status: { A: 'added', M: 'changed', D: 'deleted', R: 'renamed', C: 'renamed' }[st] ?? 'changed',
      similarity: st === 'R' ? Number(parts[0].slice(1)) : undefined,
      oldPath,
      path: newPath ?? oldPath,
      add: ns[0] === '-' ? 0 : Number(ns[0]),
      del: ns[1] === '-' ? 0 : Number(ns[1]),
      binary: ns[0] === '-'
    }
  })

  const headTree = new Set(git('ls-tree', '-r', '--name-only', head).split('\n'))
  const baseTree = new Set(git('ls-tree', '-r', '--name-only', mergeBase).split('\n'))
  const showCache = new Map()
  const show = (rev, p) => {
    const k = `${rev}:${p}`
    if (!showCache.has(k)) showCache.set(k, tryGit('show', k))
    return showCache.get(k)
  }

  // ---------- unified diff per file ----------
  const fullDiff = git('diff', '-M', '--no-color', '--no-ext-diff', '-U3', `${base}...${head}`)
  const diffChunks = fullDiff.split(/^(?=diff --git )/m).filter(Boolean)
  function parseDiff(chunk) {
    const lines = chunk.split('\n')
    const hunks = []
    let h = null
    let o = 0
    let n = 0
    for (const l of lines) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(l)
      if (m) {
        o = Number(m[1])
        n = Number(m[2])
        h = { header: l, lines: [] }
        hunks.push(h)
        continue
      }
      if (!h) continue
      if (l.startsWith('+')) h.lines.push(['+', null, n++, l.slice(1)])
      else if (l.startsWith('-')) h.lines.push(['-', o++, null, l.slice(1)])
      else if (l.startsWith(' ')) h.lines.push([' ', o++, n++, l.slice(1)])
      else if (l.startsWith('\\')) h.lines.push(['\\', null, null, l])
    }
    return hunks
  }
  for (const chunk of diffChunks) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk)
    if (!m) continue
    const f = files.find((x) => x.path === m[2] || x.oldPath === m[1])
    if (f) f.hunks = parseDiff(chunk)
  }

  // ---------- nx project + category ----------
  const projCache = new Map()
  function projectOf(p) {
    let dir = path.posix.dirname(p)
    while (dir && dir !== '.') {
      if (projCache.has(dir)) return projCache.get(dir)
      const pj = `${dir}/project.json`
      if (headTree.has(pj) || baseTree.has(pj)) {
        let name = dir
        try {
          name = JSON.parse(show(headTree.has(pj) ? head : mergeBase, pj)).name ?? dir
        } catch {}
        const res = { name, root: dir }
        projCache.set(dir, res)
        return res
      }
      dir = path.posix.dirname(dir)
    }
    return { name: '(workspace root)', root: '' }
  }
  // Columns come from the layout (src/core/layout.ts): frontend or backend layers, chosen per MR.
  const layout = input.layout?.layout ?? FRONTEND
  const CATS = layout.columns.map((c) => [c[0], c[1]])
  const WEIGHT = Object.fromEntries(layout.columns.map((c) => [c[0], c[2]]))
  const isTest = (p) => /\.(spec|test|cy)\.[tj]sx?$|\.feature$|step-definitions|(^|\/)(e2e|cypress)\//.test(p)
  const kindOfFile = (p) => {
    if (/\.tsx?$/.test(p)) return 'ts'
    if (/\.html$/.test(p)) return 'html'
    if (/\.s?css$/.test(p)) return 'scss'
    if (/\.json$/.test(p)) return 'json'
    if (/\.ya?ml$/.test(p)) return 'yaml'
    if (/\.md$/.test(p)) return 'md'
    return 'other'
  }
  for (const f of files) {
    f.project = projectOf(f.path)
    const placed = classify(
      {
        path: f.path,
        project: f.project.name,
        root: f.project.root,
        content: () => show(f.status === 'deleted' ? mergeBase : head, f.status === 'deleted' ? f.oldPath : f.path)
      },
      layout
    )
    f.category = placed.column
    f.rule = placed.why
    f.test = isTest(f.path) || f.category === 'tests'
    f.lang = kindOfFile(f.path)
    f.stories = /\.stories\.ts$/.test(f.path)
  }

  // ---------- TypeScript symbol extraction ----------
  const unclassified = []
  const norm = (s) => s.replace(/\s+/g, ' ').trim()
  const short = (s, n = 140) => {
    const x = norm(s)
    return x.length > n ? `${x.slice(0, n - 1)}…` : x
  }
  function nameText(n, sf) {
    if (!n) return '(anonymous)'
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)) return n.text
    return n.getText(sf)
  }
  function calleeName(expr) {
    // input.required<T>() -> 'input.required'; this.actions$.pipe -> pipe
    let e = expr
    while (e && ts.isCallExpression(e)) e = e.expression
    if (!e) return ''
    if (ts.isIdentifier(e)) return e.text
    if (ts.isPropertyAccessExpression(e)) {
      const left = ts.isIdentifier(e.expression) ? e.expression.text : ''
      return left ? `${left}.${e.name.text}` : e.name.text
    }
    return ''
  }
  function unwrap(e) {
    while (
      e &&
      (ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e) || ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression?.(e))
    )
      e = e.expression
    return e
  }
  function lineRange(node, sf) {
    const s = sf.getLineAndCharacterOfPosition(node.getStart(sf, true)).line + 1
    const e = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1
    return [s, e]
  }
  const fullText = (node, sf) => sf.text.slice(node.getStart(sf, true), node.getEnd())
  const isExported = (node) =>
    !!(ts.getCombinedModifierFlags?.(node) & ts.ModifierFlags.Export) ||
    !!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  const decoratorsOf = (node) => (ts.canHaveDecorators?.(node) ? (ts.getDecorators(node) ?? []) : (node.decorators ?? []))

  function typeMembers(members, sf) {
    const out = []
    for (const m of members) {
      const nm = m.name
        ? nameText(m.name, sf)
        : ts.isIndexSignatureDeclaration(m)
          ? '[index]'
          : ts.isCallSignatureDeclaration(m)
            ? '()'
            : '(member)'
      const q = m.questionToken ? '?' : ''
      const ty = m.type ? m.type.getText(sf) : ''
      out.push({
        name: nm,
        kind: ts.isMethodSignature(m) ? 'method' : 'field',
        summary: ty ? `${nm}${q}: ${short(ty, 110)}` : short(m.getText(sf)),
        cmp: norm(`${q}${m.getText(sf)}`),
        range: lineRange(m, sf)
      })
    }
    return out
  }

  function objectLiteralProps(obj, sf) {
    const out = {}
    if (!obj || !ts.isObjectLiteralExpression(obj)) return out
    for (const p of obj.properties) {
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
        out[nameText(p.name, sf)] = ts.isPropertyAssignment(p) ? p.initializer : p.name
    }
    return out
  }

  function classSymbol(node, sf) {
    const decos = decoratorsOf(node)
    let kind = 'class'
    const meta = {}
    for (const d of decos) {
      if (!ts.isCallExpression(d.expression)) continue
      const dn = calleeName(d.expression)
      if (['Component', 'Directive', 'Pipe', 'Injectable', 'NgModule'].includes(dn)) {
        kind = { Component: 'component', Directive: 'directive', Pipe: 'pipe', Injectable: 'service', NgModule: 'ngmodule' }[dn]
        const props = objectLiteralProps(d.expression.arguments[0], sf)
        for (const key of ['selector', 'name', 'templateUrl', 'styleUrl', 'standalone', 'changeDetection', 'providedIn']) {
          if (props[key]) meta[key] = ts.isStringLiteralLike(props[key]) ? props[key].text : props[key].getText(sf)
        }
        if (props.styleUrls && ts.isArrayLiteralExpression(props.styleUrls))
          meta.styleUrls = props.styleUrls.elements.filter(ts.isStringLiteralLike).map((e) => e.text)
        if (props.imports && ts.isArrayLiteralExpression(props.imports)) meta.imports = props.imports.elements.map((e) => e.getText(sf))
        if (props.providers) meta.providers = short(props.providers.getText(sf), 200)
        if (props.host) meta.host = short(props.host.getText(sf), 200)
      }
    }
    const members = []
    let effects = 0
    for (const m of node.members) {
      const mDecos = decoratorsOf(m).map(
        (d) => calleeName(ts.isCallExpression(d.expression) ? d.expression : d.expression) || d.expression.getText(sf)
      )
      const nm = m.name ? nameText(m.name, sf) : ts.isConstructorDeclaration(m) ? 'constructor' : '(member)'
      let mk = 'property'
      let summary = ''
      if (ts.isConstructorDeclaration(m)) {
        for (const p of m.parameters) {
          members.push({
            name: `ctor:${nameText(p.name, sf)}`,
            kind: 'inject',
            summary: `${nameText(p.name, sf)}: ${p.type ? p.type.getText(sf) : '?'} (constructor)`,
            cmp: norm(p.getText(sf))
          })
        }
        mk = 'constructor'
        summary = `constructor(${m.parameters.length} params)`
      } else if (ts.isMethodDeclaration(m)) {
        mk = 'method'
        summary = `${nm}(${m.parameters.map((p) => p.getText(sf)).join(', ')})${m.type ? `: ${m.type.getText(sf)}` : ''}`
      } else if (ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) {
        mk = ts.isGetAccessorDeclaration(m) ? 'getter' : 'setter'
        summary = `${mk === 'getter' ? 'get' : 'set'} ${nm}${m.type ? `: ${m.type.getText(sf)}` : ''}`
      } else if (ts.isPropertyDeclaration(m)) {
        const init = unwrap(m.initializer)
        const cn = init && ts.isCallExpression(init) ? calleeName(init) : ''
        const typeArgs =
          init && ts.isCallExpression(init) && init.typeArguments ? `<${init.typeArguments.map((t) => t.getText(sf)).join(', ')}>` : ''
        if (mDecos.includes('Input')) mk = 'input'
        else if (mDecos.includes('Output')) mk = 'output'
        else if (mDecos.includes('ViewChild') || mDecos.includes('ViewChildren') || mDecos.includes('ContentChild')) mk = 'query'
        else if (mDecos.includes('HostBinding') || mDecos.includes('HostListener')) mk = 'host'
        else if (/^(input|input\.required)$/.test(cn)) mk = 'input'
        else if (/^(model|model\.required)$/.test(cn)) mk = 'model'
        else if (/^(output|outputFromObservable)$/.test(cn)) mk = 'output'
        else if (cn === 'inject') mk = 'inject'
        else if (cn === 'createEffect') {
          mk = 'effect'
          effects++
        } else if (/^(viewChild|viewChildren|contentChild|contentChildren)(\.required)?$/.test(cn)) mk = 'query'
        else if (cn === 'computed') mk = 'computed'
        else if (/^(signal|linkedSignal|toSignal|resource|httpResource|rxResource)$/.test(cn)) mk = 'signal'
        else if (cn === 'effect') mk = 'effect()'
        if (mk === 'inject') summary = `${nm} = inject(${init.arguments.map((a) => a.getText(sf)).join(', ')})`
        else if (['input', 'model', 'output'].includes(mk) && cn)
          summary = `${nm} = ${cn}${typeArgs}(${short(init.arguments.map((a) => a.getText(sf)).join(', '), 60)})`
        else if (mk === 'input' || mk === 'output')
          summary = `@${mDecos.find((d) => d === 'Input' || d === 'Output')}() ${nm}${m.type ? `: ${m.type.getText(sf)}` : ''}`
        else summary = `${nm}${m.type ? `: ${m.type.getText(sf)}` : ''}${init ? ` = ${short(init.getText(sf), 70)}` : ''}`
      }
      // the full signature (the summary is shortened) and visibility, for the change-kind rules
      const sig =
        ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m)
          ? norm(`(${m.parameters.map((p) => p.getText(sf)).join(', ')})${m.type ? `: ${m.type.getText(sf)}` : ''}`)
          : undefined
      const priv =
        !!m.modifiers?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword) ||
        (m.name && ts.isPrivateIdentifier(m.name))
      members.push({
        name: nm,
        kind: mk,
        summary: short(summary, 160),
        cmp: norm(fullText(m, sf)),
        range: lineRange(m, sf),
        ...(sig ? { sig } : {}),
        ...(priv ? { priv: true } : {})
      })
    }
    if (kind === 'class' && effects > 0) kind = 'effects'
    const heritage = node.heritageClauses?.map((h) => h.getText(sf)).join(' ') ?? ''
    if (heritage) meta.heritage = short(heritage, 160)
    if ((kind === 'class' || kind === 'service') && (/Guard$/.test(node.name?.text ?? '') || /Guard\b|CanActivate|CanMatch/.test(heritage)))
      kind = 'guard'
    if ((kind === 'class' || kind === 'service') && /Resolver$/.test(node.name?.text ?? '')) kind = 'resolver'
    if (kind === 'service' && effects > 0) kind = 'effects'
    if (meta.templateUrl || meta.styleUrl || meta.styleUrls)
      meta.assets = [meta.templateUrl, meta.styleUrl, ...(meta.styleUrls ?? [])].filter(Boolean)
    return { kind, meta, members }
  }

  const NGRX_KIND = {
    createAction: 'action',
    createActionGroup: 'action-group',
    createReducer: 'reducer',
    createSelector: 'selector',
    createFeatureSelector: 'selector',
    createSelectorFactory: 'selector',
    createFeature: 'feature',
    createEffect: 'effect',
    signalStore: 'signal-store',
    signalStoreFeature: 'signal-store',
    createEntityAdapter: 'entity-adapter',
    makeEnvironmentProviders: 'providers'
  }

  function variableSymbol(decl, statement, sf) {
    const init = unwrap(decl.initializer)
    const typeText = decl.type ? decl.type.getText(sf) : ''
    let kind = 'const'
    let members = []
    const meta = {}
    if (init && ts.isCallExpression(init)) {
      const cn = calleeName(init)
      if (NGRX_KIND[cn]) kind = NGRX_KIND[cn]
      else if (cn === 'createSelectorFactory' || /^select/.test(cn)) kind = 'selector'
      else if (/^(provide|make).*Providers?$/.test(cn)) kind = 'providers'
      meta.call = cn
      if (kind === 'action-group') {
        const props = objectLiteralProps(init.arguments[0], sf)
        if (props.source) meta.source = props.source.getText(sf)
        const ev = props.events
        if (ev && ts.isObjectLiteralExpression(ev)) {
          members = ev.properties.map((p) => ({
            name: nameText(p.name, sf),
            kind: 'event',
            summary: short(p.getText(sf)),
            cmp: norm(p.getText(sf)),
            range: lineRange(p, sf)
          }))
        }
      } else if (kind === 'action') {
        meta.type = init.arguments[0]?.getText(sf)
      } else if (kind === 'reducer' || kind === 'feature') {
        const ons = []
        const visit = (n) => {
          if (ts.isCallExpression(n) && calleeName(n) === 'on') {
            const acts = n.arguments
              .slice(0, -1)
              .map((a) => a.getText(sf))
              .join(', ')
            ons.push({
              name: `on(${acts})`,
              kind: 'on',
              summary: `on(${short(acts, 100)})`,
              cmp: norm(n.getText(sf)),
              range: lineRange(n, sf)
            })
          }
          ts.forEachChild(n, visit)
        }
        visit(init)
        members = ons
      }
    } else if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      kind = /CanActivate|CanMatch|CanDeactivate|ResolveFn|CanActivateChild/.test(typeText)
        ? 'guard'
        : /Interceptor/.test(typeText)
          ? 'interceptor'
          : 'function'
      meta.signature = short(
        `(${init.parameters.map((p) => p.getText(sf)).join(', ')})${init.type ? `: ${init.type.getText(sf)}` : ''}`,
        200
      )
    } else if (init && ts.isNewExpression(init) && calleeName(init.expression) === 'InjectionToken') {
      kind = 'token'
    } else if (/\bRoutes?\b/.test(typeText)) {
      kind = 'routes'
    }
    if (kind === 'const' && /CanActivate|CanMatch|ResolveFn/.test(typeText)) kind = 'guard'
    if (kind === 'const' && /Routes?\b/.test(typeText)) kind = 'routes'
    if (kind === 'const' || kind === 'routes') {
      if (init && ts.isObjectLiteralExpression(init)) {
        members = init.properties.map((p) => ({
          name: p.name ? nameText(p.name, sf) : '...',
          kind: 'prop',
          summary: short(p.getText(sf)),
          cmp: norm(p.getText(sf)),
          range: lineRange(p, sf)
        }))
      } else if (init && ts.isArrayLiteralExpression(init)) {
        members = init.elements.map((e, i) => {
          let nm = `[${i}]`
          if (ts.isObjectLiteralExpression(e)) {
            const pp = objectLiteralProps(e, sf)
            if (pp.path) nm = `path: ${pp.path.getText(sf)}`
            else if (pp.name) nm = `name: ${pp.name.getText(sf)}`
          }
          return { name: nm, kind: 'item', summary: short(e.getText(sf)), cmp: norm(e.getText(sf)), range: lineRange(e, sf) }
        })
      }
    }
    if (typeText) meta.type = short(typeText, 120)
    return { kind, meta, members }
  }

  function testSymbols(st, sf) {
    // top-level describe(...) blocks -> symbol with nested it(...) titles as members
    const call = st.expression
    const cn = calleeName(call)
    if (!/^(describe|fdescribe|xdescribe|describe\.each|describe\.skip|describe\.only)$/.test(cn)) return null
    const title =
      call.arguments[0] && ts.isStringLiteralLike(call.arguments[0]) ? call.arguments[0].text : (call.arguments[0]?.getText(sf) ?? '')
    const members = []
    const visit = (n, prefix) => {
      if (ts.isCallExpression(n)) {
        const c = calleeName(n)
        const t0 = n.arguments[0]
        const tt = t0 && ts.isStringLiteralLike(t0) ? t0.text : (t0?.getText(sf) ?? '')
        if (/^(it|fit|xit|test|it\.each|test\.each)$/.test(c)) {
          members.push({
            name: `${prefix}${tt}`,
            kind: 'test',
            summary: `${prefix}${tt}`,
            cmp: norm(n.getText(sf)),
            range: lineRange(n, sf)
          })
          return
        }
        if (/^(describe|fdescribe|xdescribe|describe\.each)$/.test(c) && n !== call) {
          ts.forEachChild(n, (k) => visit(k, `${prefix}${tt} › `))
          return
        }
      }
      ts.forEachChild(n, (k) => visit(k, prefix))
    }
    ts.forEachChild(call, (k) => visit(k, ''))
    return { name: `describe: ${title}`, kind: 'describe', members }
  }

  // Cucumber step definitions (Given/When/Then) and Cypress custom commands at the top level.
  function e2eSymbol(st, sf) {
    const call = st.expression
    const callee = call.expression.getText(sf)
    const a0 = call.arguments[0]
    const title = a0 && ts.isStringLiteralLike(a0) ? a0.text : a0 ? short(a0.getText(sf), 90) : ''
    if (/^(Given|When|Then|And|But|Step|defineStep)$/.test(callee)) return { name: `${callee} ${title}`, kind: 'step', members: [] }
    if (/^Cypress\.Commands\.(add|overwrite|addQuery)$/.test(callee))
      return { name: `cy.${title}`, kind: 'command', meta: { call: callee }, members: [] }
    return null
  }

  function analyzeTs(src, p) {
    const sf = ts.createSourceFile(p, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const symbols = []
    const imports = []
    const reexports = []
    const add = (s, node) => {
      s.range = lineRange(node, sf)
      s.cmp = norm(fullText(node, sf))
      s.exported = isExported(node)
      symbols.push(s)
    }
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st)) {
        const spec = st.moduleSpecifier.text
        const names = []
        const cl = st.importClause
        if (cl?.name) names.push('default')
        if (cl?.namedBindings) {
          if (ts.isNamespaceImport(cl.namedBindings)) names.push('*')
          else for (const el of cl.namedBindings.elements) names.push((el.propertyName ?? el.name).text)
        }
        const typeOnly =
          !!cl?.isTypeOnly ||
          (cl?.namedBindings &&
            ts.isNamedImports(cl.namedBindings) &&
            cl.namedBindings.elements.length > 0 &&
            cl.namedBindings.elements.every((e) => e.isTypeOnly))
        imports.push({ spec, names, typeOnly: !!typeOnly })
      } else if (ts.isExportDeclaration(st)) {
        if (st.moduleSpecifier) {
          const names =
            st.exportClause && ts.isNamedExports(st.exportClause)
              ? st.exportClause.elements.map((e) => ({ local: (e.propertyName ?? e.name).text, exported: e.name.text }))
              : '*'
          reexports.push({ spec: st.moduleSpecifier.text, names, typeOnly: st.isTypeOnly })
          add(
            {
              name: `export ${st.isTypeOnly ? 'type ' : ''}from '${st.moduleSpecifier.text}'`,
              kind: 're-export',
              members:
                names === '*'
                  ? [{ name: '*', kind: 'name', summary: '*', cmp: '*' }]
                  : names.map((n) => ({
                      name: n.exported,
                      kind: 'name',
                      summary: n.local === n.exported ? n.exported : `${n.local} as ${n.exported}`,
                      cmp: `${n.local}:${n.exported}`
                    }))
            },
            st
          )
        } else {
          add({ name: `export { … }`, kind: 'export-list', members: [] }, st)
        }
      } else if (ts.isInterfaceDeclaration(st)) {
        const ext = st.heritageClauses?.map((h) => h.getText(sf)).join(' ') ?? ''
        add({ name: st.name.text, kind: 'interface', meta: ext ? { extends: ext } : {}, members: typeMembers(st.members, sf) }, st)
      } else if (ts.isTypeAliasDeclaration(st)) {
        let members = []
        const collect = (t) => {
          if (ts.isTypeLiteralNode(t)) members.push(...typeMembers(t.members, sf))
          else if (ts.isIntersectionTypeNode(t)) t.types.forEach(collect)
          else if (ts.isParenthesizedTypeNode(t)) collect(t.type)
        }
        collect(st.type)
        if (!members.length && ts.isUnionTypeNode(st.type)) {
          members = st.type.types.map((u) => ({
            name: u.getText(sf),
            kind: 'variant',
            summary: short(u.getText(sf)),
            cmp: norm(u.getText(sf))
          }))
        }
        add({ name: st.name.text, kind: 'type', meta: members.length ? {} : { type: short(st.type.getText(sf), 200) }, members }, st)
      } else if (ts.isEnumDeclaration(st)) {
        add(
          {
            name: st.name.text,
            kind: 'enum',
            members: st.members.map((m) => ({
              name: nameText(m.name, sf),
              kind: 'member',
              summary: short(m.getText(sf)),
              cmp: norm(m.getText(sf)),
              range: lineRange(m, sf)
            }))
          },
          st
        )
      } else if (ts.isClassDeclaration(st)) {
        const c = classSymbol(st, sf)
        add({ name: st.name?.text ?? 'default class', ...c }, st)
      } else if (ts.isFunctionDeclaration(st)) {
        add(
          {
            name: st.name?.text ?? 'default function',
            kind: 'function',
            meta: {
              signature: short(`(${st.parameters.map((p) => p.getText(sf)).join(', ')})${st.type ? `: ${st.type.getText(sf)}` : ''}`, 200)
            },
            members: []
          },
          st
        )
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          const v = variableSymbol(d, st, sf)
          const s = { name: nameText(d.name, sf), ...v }
          // one statement may declare several names; give each the statement range
          add(s, st.declarationList.declarations.length === 1 ? st : d)
          if (st.declarationList.declarations.length > 1) s.exported = isExported(st)
        }
      } else if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression)) {
        const t = testSymbols(st, sf) ?? e2eSymbol(st, sf)
        if (t) add(t, st)
        else
          unclassified.push({
            file: p,
            what: `top-level call ${calleeName(st.expression) || '(expression)'} at line ${lineRange(st, sf)[0]}`
          })
      } else if (ts.isExportAssignment(st)) {
        add({ name: 'export default', kind: 'const', members: [] }, st)
      } else if (ts.isModuleDeclaration(st)) {
        add({ name: nameText(st.name, sf), kind: 'namespace', members: [] }, st)
      } else if (st.kind !== ts.SyntaxKind.EmptyStatement) {
        unclassified.push({ file: p, what: `${ts.SyntaxKind[st.kind]} at line ${lineRange(st, sf)[0]}` })
      }
    }
    // de-duplicate names (e.g. two describe blocks with the same title)
    const seen = new Map()
    for (const s of symbols) {
      const k = s.name
      const c = seen.get(k) ?? 0
      seen.set(k, c + 1)
      if (c) s.name = `${k} #${c + 1}`
    }
    return { symbols, imports, reexports }
  }

  function diffMembers(a = [], b = []) {
    const am = new Map(a.map((m) => [m.name, m]))
    const bm = new Map(b.map((m) => [m.name, m]))
    const out = []
    for (const m of b) {
      const o = am.get(m.name)
      if (!o) out.push({ name: m.name, kind: m.kind, status: 'added', head: m.summary, headRange: m.range })
      else if (o.cmp !== m.cmp) {
        const sigChanged = o.sig !== undefined && m.sig !== undefined && o.sig !== m.sig
        out.push({
          name: m.name,
          kind: m.kind,
          status: o.summary !== m.summary || sigChanged ? 'type-changed' : 'body-changed',
          base: o.summary,
          head: m.summary,
          headRange: m.range,
          baseRange: o.range,
          ...(sigChanged ? { baseSig: o.sig, headSig: m.sig } : {}),
          ...(m.priv ? { priv: true } : {})
        })
      } else out.push({ name: m.name, kind: m.kind, status: 'unchanged', head: m.summary, headRange: m.range })
    }
    for (const m of a) if (!bm.has(m.name)) out.push({ name: m.name, kind: m.kind, status: 'removed', base: m.summary, baseRange: m.range })
    return out
  }

  function diffSymbols(baseA, headA) {
    const bm = new Map((baseA?.symbols ?? []).map((s) => [s.name, s]))
    const hm = new Map((headA?.symbols ?? []).map((s) => [s.name, s]))
    const res = []
    for (const s of headA?.symbols ?? []) {
      const o = bm.get(s.name)
      const members = diffMembers(o?.members, s.members)
      const status = !o ? 'added' : o.cmp === s.cmp ? 'unchanged' : 'changed'
      const metaChanges = []
      if (o)
        for (const k of new Set([...Object.keys(o.meta ?? {}), ...Object.keys(s.meta ?? {})])) {
          const x = JSON.stringify(o.meta?.[k])
          const y = JSON.stringify(s.meta?.[k])
          if (x !== y) metaChanges.push({ key: k, base: o.meta?.[k], head: s.meta?.[k] })
        }
      res.push({
        name: s.name,
        kind: o && o.kind !== s.kind ? `${o.kind}→${s.kind}` : s.kind,
        status,
        exported: s.exported,
        meta: s.meta ?? {},
        metaChanges,
        members: status === 'added' ? members : members,
        headRange: s.range,
        baseRange: o?.range
      })
    }
    for (const s of baseA?.symbols ?? []) {
      if (hm.has(s.name)) continue
      res.push({
        name: s.name,
        kind: s.kind,
        status: 'removed',
        exported: s.exported,
        meta: s.meta ?? {},
        metaChanges: [],
        members: diffMembers(s.members, []),
        baseRange: s.range
      })
    }
    return res
  }

  // ---------- import resolution ----------
  // 1) relative specs; 2) tsconfig `paths`: the root tsconfig.base.json / tsconfig.json for every
  // file, and nested tsconfig*.json files with their own `paths` for the files under their folder
  // (targets relative to that config's baseUrl or folder); 3) workspace packages: any package.json
  // in the repo (pnpm / npm / yarn workspaces) by its "name", entry from "exports" (source-looking
  // conditions first, so `my-source: ./src/index.ts` wins over ./dist), types, main, else
  // src/index.ts. Bare specs that look internal but resolve to nothing are listed in `unresolved`.
  const parseJsonc = (name, text) => {
    if (text == null) return null
    try {
      return ts ? (ts.parseConfigFileTextToJson(name, text).config ?? null) : JSON.parse(text)
    } catch {
      return null
    }
  }
  const exists = (p) => headTree.has(p)
  function resolveFile(p) {
    p = path.posix.normalize(p).replace(/^\.\//, '')
    if (p.startsWith('../')) return null
    for (const c of [p, `${p}.ts`, `${p}.tsx`, `${p}.mts`, `${p}.d.ts`, `${p}/index.ts`, `${p}/index.tsx`, `${p}.json`])
      if (exists(c)) return c
    for (const [js, tsx] of [
      [/\.js$/, '.ts'],
      [/\.js$/, '.tsx'],
      [/\.mjs$/, '.mts'],
      [/\.jsx$/, '.tsx']
    ])
      if (js.test(p) && exists(p.replace(js, tsx))) return p.replace(js, tsx)
    return null
  }
  /** One tsconfig's `paths`, with targets made repo-relative. */
  function pathsOf(configPath, seen = new Set()) {
    if (seen.has(configPath) || seen.size > 8) return null
    seen.add(configPath)
    const cfg = parseJsonc(configPath, show(head, configPath))
    if (!cfg) return null
    const dir = path.posix.dirname(configPath)
    const co = cfg.compilerOptions ?? {}
    if (co.paths) {
      const baseDir = co.baseUrl ? path.posix.join(dir, co.baseUrl) : dir
      return Object.entries(co.paths).map(([k, v]) => [
        k,
        (Array.isArray(v) ? v : [v]).map((t) => path.posix.normalize(path.posix.join(baseDir, t)))
      ])
    }
    // inherited through "extends" (a relative file; package configs are not followed)
    for (const ext of [].concat(cfg.extends ?? [])) {
      if (typeof ext !== 'string' || !ext.startsWith('.')) continue
      let target = path.posix.normalize(path.posix.join(dir, ext))
      if (!target.endsWith('.json')) target += '.json'
      if (exists(target)) return pathsOf(target, seen)
    }
    return null
  }
  const aliasTable = (entries) => {
    const exact = new Map()
    const wild = []
    for (const [k, v] of entries ?? []) {
      if (k.endsWith('*')) wild.push([k.slice(0, -1), v.map((t) => t.replace(/\*$/, ''))])
      else exact.set(k, v)
    }
    wild.sort((x, y) => y[0].length - x[0].length)
    return { exact, wild }
  }
  const tsconfigName = headTree.has('tsconfig.base.json') ? 'tsconfig.base.json' : 'tsconfig.json'
  const rootAliases = aliasTable(pathsOf(tsconfigName))
  // nested configs that define their own paths (one git grep), scoped to their folder, deepest first
  const scopedAliases = (tryGit('grep', '-l', '--no-color', '"paths"', head, '--', '*/tsconfig*.json') ?? '')
    .split('\n')
    .map((l) => l.trim().replace(`${head}:`, ''))
    .filter((p) => p && p !== tsconfigName && p.includes('/') && !p.includes('node_modules/'))
    .map((p) => ({ dir: path.posix.dirname(p), table: aliasTable(pathsOf(p)) }))
    .filter((x) => x.table.exact.size || x.table.wild.length)
    .sort((x, y) => y.dir.length - x.dir.length)
  // workspace packages by name: `"name": "…"` of every package.json at head, in one git grep
  const workspacePkgs = new Map()
  for (const line of (
    tryGit('grep', '-n', '-m1', '--no-color', '-E', '^[[:space:]]*"name"[[:space:]]*:', head, '--', 'package.json', '*/package.json') ?? ''
  ).split('\n')) {
    const m = /^[^:]+:(.*package\.json):\d+:\s*"name"\s*:\s*"([^"]+)"/.exec(line)
    if (!m || m[1].includes('node_modules/')) continue
    const dir = path.posix.dirname(m[1])
    if (!workspacePkgs.has(m[2])) workspacePkgs.set(m[2], { dir: dir === '.' ? '' : dir, json: undefined })
  }
  // declared npm dependencies (root package.json and the importing file's own package), not workspace ones
  const depsOf = (json) =>
    Object.entries({
      ...(json?.dependencies ?? {}),
      ...(json?.devDependencies ?? {}),
      ...(json?.peerDependencies ?? {}),
      ...(json?.optionalDependencies ?? {})
    })
      .filter(([, v]) => !String(v).startsWith('workspace:'))
      .map(([k]) => k)
  const rootDeps = new Set(depsOf(parseJsonc('package.json', show(head, 'package.json'))))
  const pkgDirs = [...workspacePkgs.values()].filter((p) => p.dir).sort((a, b) => b.dir.length - a.dir.length)
  function declaredDep(fromFile, name) {
    if (rootDeps.has(name)) return true
    const own = pkgDirs.find((p) => fromFile.startsWith(`${p.dir}/`))
    if (!own) return false
    if (own.json === undefined) own.json = parseJsonc('package.json', show(head, path.posix.join(own.dir, 'package.json'))) ?? null
    return depsOf(own.json).includes(name)
  }
  const workspaceScopes = new Set([...workspacePkgs.keys()].filter((n) => n.startsWith('@')).map((n) => n.split('/')[0]))
  const conditionValues = (v) =>
    typeof v === 'string'
      ? [v]
      : v && typeof v === 'object' && !Array.isArray(v)
        ? Object.values(v).flatMap(conditionValues)
        : Array.isArray(v)
          ? v.flatMap(conditionValues)
          : []
  const entryFiles = new Set()
  function packageEntry(pkg, sub) {
    if (pkg.json === undefined) pkg.json = parseJsonc('package.json', show(head, path.posix.join(pkg.dir, 'package.json'))) ?? null
    const j = pkg.json ?? {}
    const key = sub ? `./${sub}` : '.'
    const cands = []
    const ex = j.exports
    if (typeof ex === 'string' && !sub) cands.push(ex)
    else if (ex && typeof ex === 'object') {
      let v = ex[key]
      if (v === undefined && !sub && !Object.keys(ex).some((k) => k.startsWith('.'))) v = ex
      if (v === undefined)
        for (const [k, val] of Object.entries(ex))
          if (k.endsWith('*') && key.startsWith(k.slice(0, -1)))
            v = JSON.parse(
              JSON.stringify(val)
                .split('*')
                .join(key.slice(k.length - 1))
            )
      cands.push(...conditionValues(v))
    }
    if (!sub) cands.push(j.types, j.typings, j.module, j.main)
    const strs = cands.filter((c) => typeof c === 'string')
    // TypeScript sources before .d.ts / built files
    strs.sort((x, y) => Number(!/\.tsx?$/.test(x) || /\.d\.ts$/.test(x)) - Number(!/\.tsx?$/.test(y) || /\.d\.ts$/.test(y)))
    const found = (() => {
      for (const c of strs) {
        const p = path.posix.join(pkg.dir, c)
        const hit =
          resolveFile(p) ??
          resolveFile(p.replace(/\.d\.ts$|\.(c|m)?js$/, '')) ??
          resolveFile(path.posix.join(pkg.dir, c.replace(/^(\.\/)?(dist|build|lib|out)\//, '')).replace(/\.d\.ts$|\.(c|m)?js$/, ''))
        if (hit) return hit
      }
      return (
        resolveFile(path.posix.join(pkg.dir, sub || 'src/index')) ??
        (sub ? resolveFile(path.posix.join(pkg.dir, 'src', sub)) : resolveFile(path.posix.join(pkg.dir, 'index')))
      )
    })()
    if (found) entryFiles.add(found)
    return found
  }

  function viaAliases(table, spec) {
    const hit = table.exact.get(spec)
    if (hit)
      for (const t of hit) {
        const r = resolveFile(t)
        if (r) return r
      }
    for (const [pre, targets] of table.wild)
      if (spec.startsWith(pre))
        for (const t of targets) {
          const r = resolveFile(t + spec.slice(pre.length))
          if (r) return r
        }
    return null
  }
  const aliasMatches = (table, spec) => table.exact.has(spec) || table.wild.some(([pre]) => spec.startsWith(pre))
  const NODE_BUILTIN =
    /^(node:|(assert|buffer|child_process|crypto|events|fs|http|https|net|os|path|process|stream|timers|tty|url|util|worker_threads|zlib)(\/|$))/
  /** Internal imports that resolved to nothing: `file → spec`. */
  const unresolvedSet = new Map()
  function resolveSpec(spec, fromFile) {
    if (spec.startsWith('.')) {
      const r = resolveFile(path.posix.join(path.posix.dirname(fromFile), spec))
      if (!r) unresolvedSet.set(`${fromFile}|${spec}`, { file: fromFile, spec, why: 'relative path not in the head commit' })
      return r
    }
    if (NODE_BUILTIN.test(spec)) return null
    for (const sc of scopedAliases)
      if (fromFile.startsWith(`${sc.dir}/`)) {
        const r = viaAliases(sc.table, spec)
        if (r) return r
      }
    const r = viaAliases(rootAliases, spec)
    if (r) return r
    const parts = spec.split('/')
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
    const sub = parts.slice(spec.startsWith('@') ? 2 : 1).join('/')
    const pkg = workspacePkgs.get(name)
    if (pkg) {
      const e = packageEntry(pkg, sub)
      if (e) return e
      unresolvedSet.set(`${fromFile}|${spec}`, {
        file: fromFile,
        spec,
        why: `workspace package ${name} (${pkg.dir || '.'}) has no source entry for ${sub ? `./${sub}` : 'its main export'}`
      })
      return null
    }
    if (aliasMatches(rootAliases, spec) || scopedAliases.some((sc) => fromFile.startsWith(`${sc.dir}/`) && aliasMatches(sc.table, spec)))
      unresolvedSet.set(`${fromFile}|${spec}`, { file: fromFile, spec, why: 'tsconfig path alias matches, but no file at its target' })
    else if (spec.startsWith('@') && workspaceScopes.has(parts[0]) && !declaredDep(fromFile, name))
      unresolvedSet.set(`${fromFile}|${spec}`, { file: fromFile, spec, why: `no workspace package or tsconfig path named ${name}` })
    return null // an npm package
  }
  const headAnalysisCache = new Map()
  function headAnalysis(p) {
    if (!headAnalysisCache.has(p)) {
      const src = show(head, p)
      headAnalysisCache.set(p, src != null && /\.tsx?$/.test(p) ? analyzeTs(src, p) : null)
    }
    return headAnalysisCache.get(p)
  }
  // Follow barrel re-exports to the file that declares `name`.
  function definingFile(file, name, depth = 0) {
    const a = headAnalysis(file)
    if (!a || depth > 6) return file
    if (a.symbols.some((s) => s.name === name && s.kind !== 're-export')) return file
    for (const r of a.reexports) {
      const target = resolveSpec(r.spec, file)
      if (!target) continue
      if (r.names === '*') {
        const ta = headAnalysis(target)
        const has = ta && (ta.symbols.some((s) => s.name === name && s.kind !== 're-export') || ta.reexports.length)
        if (has) {
          const d = definingFile(target, name, depth + 1)
          const da = headAnalysis(d)
          if (da?.symbols.some((s) => s.name === name && s.kind !== 're-export')) return d
        }
      } else {
        const hit = r.names.find((n) => n.exported === name)
        if (hit) return definingFile(target, hit.local, depth + 1)
      }
    }
    return file
  }

  // ---------- analyse each file ----------
  const byPath = new Map(files.map((f) => [f.path, f]))
  const edges = []
  const externalNodes = new Map()
  const addEdge = (from, toPath, kind, names) => {
    if (toPath === from.path) return
    let target = byPath.get(toPath)
    if (!target) {
      if (!externalNodes.has(toPath)) {
        const proj = projectOf(toPath)
        externalNodes.set(toPath, {
          id: `u${externalNodes.size}`,
          path: toPath,
          project: proj,
          category: 'unchanged',
          status: 'unchanged',
          add: 0,
          del: 0,
          lang: kindOfFile(toPath),
          test: isTest(toPath),
          names: new Set()
        })
      }
      target = externalNodes.get(toPath)
      names?.forEach((n) => target.names.add(n))
    }
    const ex = edges.find((e) => e.from === from.id && e.to === target.id && e.kind === kind)
    if (ex) names?.forEach((n) => ex.names.includes(n) || ex.names.push(n))
    else edges.push({ from: from.id, to: target.id, kind, names: [...(names ?? [])] })
  }

  const selectorOwners = new Map()
  for (const f of files) {
    f.symbols = []
    // files-only mode (no TypeScript compiler found): line counts, diffs and categories, no symbols or imports
    if (f.lang !== 'ts' || f.binary || !ts) continue
    const baseSrc = f.oldPath ? show(mergeBase, f.oldPath) : null
    const headSrc = f.status !== 'deleted' ? show(head, f.path) : null
    const ba = baseSrc != null ? analyzeTs(baseSrc, f.oldPath) : null
    const ha = headSrc != null ? headAnalysis(f.path) : null
    f.symbols = diffSymbols(ba, ha)
    if (ha) {
      for (const imp of ha.imports) {
        const target = resolveSpec(imp.spec, f.path)
        if (!target) continue
        const kind = imp.typeOnly ? 'type-import' : 'import'
        const isBarrel = /(^|\/)index\.ts$/.test(target) || headAnalysis(target)?.reexports.length
        if (isBarrel && !input.showBarrels && imp.names.length && !imp.names.includes('*')) {
          const groups = new Map()
          for (const n of imp.names) {
            const d = definingFile(target, n)
            if (!groups.has(d)) groups.set(d, [])
            groups.get(d).push(n)
          }
          for (const [d, ns] of groups)
            addEdge(
              f,
              d,
              kind,
              ns.map((n) => `${n} (via ${imp.spec})`)
            )
        } else addEdge(f, target, kind, imp.names)
      }
      for (const r of ha.reexports) {
        const target = resolveSpec(r.spec, f.path)
        if (target) addEdge(f, target, 're-export', r.names === '*' ? ['*'] : r.names.map((n) => n.exported))
      }
      for (const s of f.symbols) {
        for (const asset of s.meta?.assets ?? []) {
          const ap = resolveFile(path.posix.join(path.posix.dirname(f.path), asset))
          if (ap) addEdge(f, ap, 'asset', [asset])
        }
        if (s.meta?.selector) for (const sel of s.meta.selector.split(',')) selectorOwners.set(sel.trim(), { file: f, name: s.name })
      }
    }
  }
  // template -> component by element selector (changed components only)
  for (const f of files) {
    if (!['html', 'ts'].includes(f.lang) || f.test || f.status === 'deleted') continue
    const src = show(head, f.path) ?? ''
    for (const [sel, owner] of selectorOwners) {
      if (!/^[a-z][\w-]*$/.test(sel) || owner.file === f) continue
      if (new RegExp(`<${sel}[\\s>/]`).test(src)) {
        edges.push({ from: f.id, to: owner.file.id, kind: 'uses', names: [`<${sel}> (${owner.name})`] })
      }
    }
  }
  // symbols removed in one file and added in another: mark as moved
  for (const f of files)
    for (const s of f.symbols) {
      if (s.status !== 'removed' && s.status !== 'added') continue
      const other = files.find(
        (g) => g !== f && g.symbols.some((x) => x.name === s.name && x.status === (s.status === 'removed' ? 'added' : 'removed'))
      )
      if (other) s.meta = { ...s.meta, [s.status === 'removed' ? 'movedTo' : 'movedFrom']: other.path }
    }
  const ext = [...externalNodes.values()].map((n) => ({ ...n, names: [...n.names] }))
  // ---------- change kinds per block (core/tags.ts) ----------
  for (const f of files) {
    const baseText = f.oldPath && !f.binary ? show(mergeBase, f.oldPath) : null
    const headText = f.status !== 'deleted' && !f.binary ? show(head, f.path) : null
    // a library entry: index.ts / public-api.ts, or the source entry of a workspace package
    const entry = entryFiles.has(f.path) || /(^|\/)(index|public[-_]api)\.ts$/.test(f.path)
    f.tags = tagFile(f, { ts, baseText, headText, entry, rules: input.tagRules ?? DEFAULT_TAG_RULES })
  }
  const unresolved = [...unresolvedSet.values()]
    .filter((u) => byPath.has(u.file))
    .sort((a, b) => a.file.localeCompare(b.file) || a.spec.localeCompare(b.spec))

  // ---------- review order ----------
  const ROLE = (f) => {
    if (f.test) return 90
    if (f.lang === 'md') return 95
    if (f.stories) return 88
    const cat = WEIGHT[f.category] ?? 80
    const syms = f.symbols.map((s) => s.kind).join(' ')
    if (f.lang === 'ts' && /\/index\.ts$/.test(f.path)) return cat + 1
    if (f.lang === 'ts' && /interface|type|enum/.test(syms) && !/component|service|class/.test(syms)) return Math.min(cat, 2)
    if (/service|effects|reducer|selector|action/.test(syms)) return Math.min(cat + 2, 15)
    if (/guard|routes|providers/.test(syms)) return 35
    if (f.lang === 'ts' && /component/.test(syms)) return cat + 3
    if (f.lang === 'html') return cat + 5
    if (f.lang === 'scss') return cat + 6
    if (f.stories) return 88
    return cat + 4
  }
  // within a role, dependencies first (topological by import edges)
  const deps = new Map(files.map((f) => [f.id, new Set()]))
  for (const e of edges) if (deps.has(e.from) && deps.has(e.to) && e.kind !== 'uses') deps.get(e.from).add(e.to)
  const depth = new Map()
  const depthOf = (id, seen = new Set()) => {
    if (depth.has(id)) return depth.get(id)
    if (seen.has(id)) return 0
    seen.add(id)
    let d = 0
    for (const t of deps.get(id) ?? []) d = Math.max(d, depthOf(t, seen) + 1)
    depth.set(id, d)
    return d
  }
  const order = [...files].sort((a, b) => ROLE(a) - ROLE(b) || depthOf(a.id) - depthOf(b.id) || a.path.localeCompare(b.path))
  order.forEach((f, i) => (f.order = i + 1))

  for (const f of files)
    if (f.rule === 'no rule matched')
      unclassified.push({ file: f.path, what: `no layout rule matched: column "${f.category}" (project ${f.project.name})` })

  // ---------- verification against git diff --stat ----------
  const totals = { files: files.length, add: files.reduce((s, f) => s + f.add, 0), del: files.reduce((s, f) => s + f.del, 0) }
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(shortstat)
  const statCheck = {
    shortstat,
    ok: !!m && Number(m[1]) === totals.files && Number(m[2] ?? 0) === totals.add && Number(m[3] ?? 0) === totals.del
  }
  let hunkLineCheck = true
  for (const f of files) {
    const a = (f.hunks ?? []).flatMap((h) => h.lines).filter((l) => l[0] === '+').length
    const d = (f.hunks ?? []).flatMap((h) => h.lines).filter((l) => l[0] === '-').length
    if (!f.binary && (a !== f.add || d !== f.del)) {
      hunkLineCheck = false
      unclassified.push({ file: f.path, what: `parsed hunks +${a}/-${d} differ from numstat +${f.add}/-${f.del}` })
    }
  }
  statCheck.hunks = hunkLineCheck

  return {
    modelVersion: MODEL_VERSION,
    generatedAt: new Date().toISOString(),
    mode: input.mode,
    symbols: !!ts,
    mr: input.mr ?? null,
    refs: { base, head, mergeBase, start: input.startSha ?? base },
    totals,
    statCheck,
    categories: CATS,
    // columns in review order (weight), for the order hint
    layoutColumns: [...layout.columns].sort((a, b) => a[2] - b[2]),
    layout: {
      id: layout.id,
      label: layout.label,
      cols: layout.cols,
      why: input.layout?.why ?? 'default layout',
      warnings: input.layout?.warnings ?? []
    },
    files: files.map((f) => ({ ...f, project: f.project.name, projectRoot: f.project.root })),
    external: ext.map((n) => ({ ...n, project: n.project.name, projectRoot: n.project.root })),
    edges,
    unresolved,
    unclassified
  }
}
