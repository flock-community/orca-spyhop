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
    const statusLetter = parts[0][0]
    const oldPath = statusLetter === 'R' || statusLetter === 'C' ? parts[1] : statusLetter === 'A' ? null : parts[1]
    const newPath = statusLetter === 'R' || statusLetter === 'C' ? parts[2] : statusLetter === 'D' ? null : parts[1]
    const lineStats = numstat[i].split('\t')
    return {
      id: `f${i}`,
      status: { A: 'added', M: 'changed', D: 'deleted', R: 'renamed', C: 'renamed' }[statusLetter] ?? 'changed',
      similarity: statusLetter === 'R' ? Number(parts[0].slice(1)) : undefined,
      oldPath,
      path: newPath ?? oldPath,
      add: lineStats[0] === '-' ? 0 : Number(lineStats[0]),
      del: lineStats[1] === '-' ? 0 : Number(lineStats[1]),
      binary: lineStats[0] === '-'
    }
  })

  const headTree = new Set(git('ls-tree', '-r', '--name-only', head).split('\n'))
  const baseTree = new Set(git('ls-tree', '-r', '--name-only', mergeBase).split('\n'))
  const showCache = new Map()
  const readAt = (rev, filePath) => {
    const cacheKey = `${rev}:${filePath}`
    if (!showCache.has(cacheKey)) showCache.set(cacheKey, tryGit('show', cacheKey))
    return showCache.get(cacheKey)
  }

  // ---------- unified diff per file ----------
  const fullDiff = git('diff', '-M', '--no-color', '--no-ext-diff', '-U3', `${base}...${head}`)
  const diffChunks = fullDiff.split(/^(?=diff --git )/m).filter(Boolean)
  function parseFileHunks(chunk) {
    const lines = chunk.split('\n')
    const hunks = []
    let hunk = null
    let oldLine = 0
    let newLine = 0
    for (const line of lines) {
      const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
      if (hunkHeader) {
        oldLine = Number(hunkHeader[1])
        newLine = Number(hunkHeader[2])
        hunk = { header: line, lines: [] }
        hunks.push(hunk)
        continue
      }
      if (!hunk) continue
      if (line.startsWith('+')) hunk.lines.push(['+', null, newLine++, line.slice(1)])
      else if (line.startsWith('-')) hunk.lines.push(['-', oldLine++, null, line.slice(1)])
      else if (line.startsWith(' ')) hunk.lines.push([' ', oldLine++, newLine++, line.slice(1)])
      else if (line.startsWith('\\')) hunk.lines.push(['\\', null, null, line])
    }
    return hunks
  }
  for (const chunk of diffChunks) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk)
    if (!match) continue
    const file = files.find((candidate) => candidate.path === match[2] || candidate.oldPath === match[1])
    if (file) file.hunks = parseFileHunks(chunk)
  }

  // ---------- nx project + category ----------
  const projectCache = new Map()
  function projectOf(filePath) {
    let dir = path.posix.dirname(filePath)
    while (dir && dir !== '.') {
      if (projectCache.has(dir)) return projectCache.get(dir)
      const projectJsonPath = `${dir}/project.json`
      if (headTree.has(projectJsonPath) || baseTree.has(projectJsonPath)) {
        let name = dir
        try {
          name = JSON.parse(readAt(headTree.has(projectJsonPath) ? head : mergeBase, projectJsonPath)).name ?? dir
        } catch {}
        const project = { name, root: dir }
        projectCache.set(dir, project)
        return project
      }
      dir = path.posix.dirname(dir)
    }
    return { name: '(workspace root)', root: '' }
  }
  // Columns come from the layout (src/core/layout.ts): frontend or backend layers, chosen per MR.
  const layout = input.layout?.layout ?? FRONTEND
  const categories = layout.columns.map((column) => [column[0], column[1]])
  const columnWeight = Object.fromEntries(layout.columns.map((column) => [column[0], column[2]]))
  const isTest = (filePath) => /\.(spec|test|cy)\.[tj]sx?$|\.feature$|step-definitions|(^|\/)(e2e|cypress)\//.test(filePath)
  const languageOf = (filePath) => {
    if (/\.tsx?$/.test(filePath)) return 'ts'
    if (/\.html$/.test(filePath)) return 'html'
    if (/\.s?css$/.test(filePath)) return 'scss'
    if (/\.json$/.test(filePath)) return 'json'
    if (/\.ya?ml$/.test(filePath)) return 'yaml'
    if (/\.md$/.test(filePath)) return 'md'
    return 'other'
  }
  for (const file of files) {
    file.project = projectOf(file.path)
    const placed = classify(
      {
        path: file.path,
        project: file.project.name,
        root: file.project.root,
        content: () => readAt(file.status === 'deleted' ? mergeBase : head, file.status === 'deleted' ? file.oldPath : file.path)
      },
      layout
    )
    file.category = placed.column
    file.rule = placed.why
    file.test = isTest(file.path) || file.category === 'tests'
    file.lang = languageOf(file.path)
    file.stories = /\.stories\.ts$/.test(file.path)
  }

  // ---------- TypeScript symbol extraction ----------
  const unclassified = []
  const squashSpaces = (text) => text.replace(/\s+/g, ' ').trim()
  const shorten = (text, maxLength = 140) => {
    const squashed = squashSpaces(text)
    return squashed.length > maxLength ? `${squashed.slice(0, maxLength - 1)}…` : squashed
  }
  function nameText(nameNode, sourceFile) {
    if (!nameNode) return '(anonymous)'
    if (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode))
      return nameNode.text
    return nameNode.getText(sourceFile)
  }
  function calleeName(expr) {
    // input.required<T>() -> 'input.required'; this.actions$.pipe -> pipe
    let callee = expr
    while (callee && ts.isCallExpression(callee)) callee = callee.expression
    if (!callee) return ''
    if (ts.isIdentifier(callee)) return callee.text
    if (ts.isPropertyAccessExpression(callee)) {
      const left = ts.isIdentifier(callee.expression) ? callee.expression.text : ''
      return left ? `${left}.${callee.name.text}` : callee.name.text
    }
    return ''
  }
  function unwrapExpression(expression) {
    while (
      expression &&
      (ts.isAsExpression(expression) ||
        ts.isSatisfiesExpression?.(expression) ||
        ts.isParenthesizedExpression(expression) ||
        ts.isTypeAssertionExpression?.(expression))
    )
      expression = expression.expression
    return expression
  }
  function lineRange(node, sourceFile) {
    const startLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile, true)).line + 1
    const endLine = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1
    return [startLine, endLine]
  }
  const fullText = (node, sourceFile) => sourceFile.text.slice(node.getStart(sourceFile, true), node.getEnd())
  const isExported = (node) =>
    !!(ts.getCombinedModifierFlags?.(node) & ts.ModifierFlags.Export) ||
    !!node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
  const decoratorsOf = (node) => (ts.canHaveDecorators?.(node) ? (ts.getDecorators(node) ?? []) : (node.decorators ?? []))

  function typeMembers(members, sourceFile) {
    const out = []
    for (const member of members) {
      const memberName = member.name
        ? nameText(member.name, sourceFile)
        : ts.isIndexSignatureDeclaration(member)
          ? '[index]'
          : ts.isCallSignatureDeclaration(member)
            ? '()'
            : '(member)'
      const optionalMark = member.questionToken ? '?' : ''
      const typeText = member.type ? member.type.getText(sourceFile) : ''
      out.push({
        name: memberName,
        kind: ts.isMethodSignature(member) ? 'method' : 'field',
        summary: typeText ? `${memberName}${optionalMark}: ${shorten(typeText, 110)}` : shorten(member.getText(sourceFile)),
        cmp: squashSpaces(`${optionalMark}${member.getText(sourceFile)}`),
        range: lineRange(member, sourceFile)
      })
    }
    return out
  }

  function objectLiteralProps(objectLiteral, sourceFile) {
    const out = {}
    if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) return out
    for (const property of objectLiteral.properties) {
      if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
        out[nameText(property.name, sourceFile)] = ts.isPropertyAssignment(property) ? property.initializer : property.name
    }
    return out
  }

  function classSymbol(node, sourceFile) {
    const decorators = decoratorsOf(node)
    let kind = 'class'
    const meta = {}
    for (const decorator of decorators) {
      if (!ts.isCallExpression(decorator.expression)) continue
      const decoratorName = calleeName(decorator.expression)
      if (['Component', 'Directive', 'Pipe', 'Injectable', 'NgModule'].includes(decoratorName)) {
        kind = { Component: 'component', Directive: 'directive', Pipe: 'pipe', Injectable: 'service', NgModule: 'ngmodule' }[decoratorName]
        const props = objectLiteralProps(decorator.expression.arguments[0], sourceFile)
        for (const key of ['selector', 'name', 'templateUrl', 'styleUrl', 'standalone', 'changeDetection', 'providedIn']) {
          if (props[key]) meta[key] = ts.isStringLiteralLike(props[key]) ? props[key].text : props[key].getText(sourceFile)
        }
        if (props.styleUrls && ts.isArrayLiteralExpression(props.styleUrls))
          meta.styleUrls = props.styleUrls.elements.filter(ts.isStringLiteralLike).map((element) => element.text)
        if (props.imports && ts.isArrayLiteralExpression(props.imports))
          meta.imports = props.imports.elements.map((element) => element.getText(sourceFile))
        if (props.providers) meta.providers = shorten(props.providers.getText(sourceFile), 200)
        if (props.host) meta.host = shorten(props.host.getText(sourceFile), 200)
      }
    }
    const members = []
    let effectCount = 0
    for (const member of node.members) {
      const memberDecorators = decoratorsOf(member).map(
        (decorator) =>
          calleeName(ts.isCallExpression(decorator.expression) ? decorator.expression : decorator.expression) ||
          decorator.expression.getText(sourceFile)
      )
      const memberName = member.name ? nameText(member.name, sourceFile) : ts.isConstructorDeclaration(member) ? 'constructor' : '(member)'
      let memberKind = 'property'
      let summary = ''
      if (ts.isConstructorDeclaration(member)) {
        for (const parameter of member.parameters) {
          members.push({
            name: `ctor:${nameText(parameter.name, sourceFile)}`,
            kind: 'inject',
            summary: `${nameText(parameter.name, sourceFile)}: ${parameter.type ? parameter.type.getText(sourceFile) : '?'} (constructor)`,
            cmp: squashSpaces(parameter.getText(sourceFile))
          })
        }
        memberKind = 'constructor'
        summary = `constructor(${member.parameters.length} params)`
      } else if (ts.isMethodDeclaration(member)) {
        memberKind = 'method'
        summary = `${memberName}(${member.parameters.map((parameter) => parameter.getText(sourceFile)).join(', ')})${member.type ? `: ${member.type.getText(sourceFile)}` : ''}`
      } else if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
        memberKind = ts.isGetAccessorDeclaration(member) ? 'getter' : 'setter'
        summary = `${memberKind === 'getter' ? 'get' : 'set'} ${memberName}${member.type ? `: ${member.type.getText(sourceFile)}` : ''}`
      } else if (ts.isPropertyDeclaration(member)) {
        const init = unwrapExpression(member.initializer)
        const initCallee = init && ts.isCallExpression(init) ? calleeName(init) : ''
        const typeArguments =
          init && ts.isCallExpression(init) && init.typeArguments
            ? `<${init.typeArguments.map((typeArgument) => typeArgument.getText(sourceFile)).join(', ')}>`
            : ''
        if (memberDecorators.includes('Input')) memberKind = 'input'
        else if (memberDecorators.includes('Output')) memberKind = 'output'
        else if (
          memberDecorators.includes('ViewChild') ||
          memberDecorators.includes('ViewChildren') ||
          memberDecorators.includes('ContentChild')
        )
          memberKind = 'query'
        else if (memberDecorators.includes('HostBinding') || memberDecorators.includes('HostListener')) memberKind = 'host'
        else if (/^(input|input\.required)$/.test(initCallee)) memberKind = 'input'
        else if (/^(model|model\.required)$/.test(initCallee)) memberKind = 'model'
        else if (/^(output|outputFromObservable)$/.test(initCallee)) memberKind = 'output'
        else if (initCallee === 'inject') memberKind = 'inject'
        else if (initCallee === 'createEffect') {
          memberKind = 'effect'
          effectCount++
        } else if (/^(viewChild|viewChildren|contentChild|contentChildren)(\.required)?$/.test(initCallee)) memberKind = 'query'
        else if (initCallee === 'computed') memberKind = 'computed'
        else if (/^(signal|linkedSignal|toSignal|resource|httpResource|rxResource)$/.test(initCallee)) memberKind = 'signal'
        else if (initCallee === 'effect') memberKind = 'effect()'
        if (memberKind === 'inject')
          summary = `${memberName} = inject(${init.arguments.map((argument) => argument.getText(sourceFile)).join(', ')})`
        else if (['input', 'model', 'output'].includes(memberKind) && initCallee)
          summary = `${memberName} = ${initCallee}${typeArguments}(${shorten(init.arguments.map((argument) => argument.getText(sourceFile)).join(', '), 60)})`
        else if (memberKind === 'input' || memberKind === 'output')
          summary = `@${memberDecorators.find((decorator) => decorator === 'Input' || decorator === 'Output')}() ${memberName}${member.type ? `: ${member.type.getText(sourceFile)}` : ''}`
        else
          summary = `${memberName}${member.type ? `: ${member.type.getText(sourceFile)}` : ''}${init ? ` = ${shorten(init.getText(sourceFile), 70)}` : ''}`
      }
      // the full signature (the summary is shortened) and visibility, for the change-kind rules
      const signature =
        ts.isMethodDeclaration(member) || ts.isConstructorDeclaration(member)
          ? squashSpaces(
              `(${member.parameters.map((parameter) => parameter.getText(sourceFile)).join(', ')})${member.type ? `: ${member.type.getText(sourceFile)}` : ''}`
            )
          : undefined
      const isPrivate =
        !!member.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword
        ) ||
        (member.name && ts.isPrivateIdentifier(member.name))
      members.push({
        name: memberName,
        kind: memberKind,
        summary: shorten(summary, 160),
        cmp: squashSpaces(fullText(member, sourceFile)),
        range: lineRange(member, sourceFile),
        ...(signature ? { sig: signature } : {}),
        ...(isPrivate ? { priv: true } : {})
      })
    }
    if (kind === 'class' && effectCount > 0) kind = 'effects'
    const heritage = node.heritageClauses?.map((clause) => clause.getText(sourceFile)).join(' ') ?? ''
    if (heritage) meta.heritage = shorten(heritage, 160)
    if ((kind === 'class' || kind === 'service') && (/Guard$/.test(node.name?.text ?? '') || /Guard\b|CanActivate|CanMatch/.test(heritage)))
      kind = 'guard'
    if ((kind === 'class' || kind === 'service') && /Resolver$/.test(node.name?.text ?? '')) kind = 'resolver'
    if (kind === 'service' && effectCount > 0) kind = 'effects'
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

  function variableSymbol(decl, statement, sourceFile) {
    const init = unwrapExpression(decl.initializer)
    const typeText = decl.type ? decl.type.getText(sourceFile) : ''
    let kind = 'const'
    let members = []
    const meta = {}
    if (init && ts.isCallExpression(init)) {
      const initCallee = calleeName(init)
      if (NGRX_KIND[initCallee]) kind = NGRX_KIND[initCallee]
      else if (initCallee === 'createSelectorFactory' || /^select/.test(initCallee)) kind = 'selector'
      else if (/^(provide|make).*Providers?$/.test(initCallee)) kind = 'providers'
      meta.call = initCallee
      if (kind === 'action-group') {
        const props = objectLiteralProps(init.arguments[0], sourceFile)
        if (props.source) meta.source = props.source.getText(sourceFile)
        const events = props.events
        if (events && ts.isObjectLiteralExpression(events)) {
          members = events.properties.map((property) => ({
            name: nameText(property.name, sourceFile),
            kind: 'event',
            summary: shorten(property.getText(sourceFile)),
            cmp: squashSpaces(property.getText(sourceFile)),
            range: lineRange(property, sourceFile)
          }))
        }
      } else if (kind === 'action') {
        meta.type = init.arguments[0]?.getText(sourceFile)
      } else if (kind === 'reducer' || kind === 'feature') {
        const onHandlers = []
        const visit = (node) => {
          if (ts.isCallExpression(node) && calleeName(node) === 'on') {
            const actions = node.arguments
              .slice(0, -1)
              .map((argument) => argument.getText(sourceFile))
              .join(', ')
            onHandlers.push({
              name: `on(${actions})`,
              kind: 'on',
              summary: `on(${shorten(actions, 100)})`,
              cmp: squashSpaces(node.getText(sourceFile)),
              range: lineRange(node, sourceFile)
            })
          }
          ts.forEachChild(node, visit)
        }
        visit(init)
        members = onHandlers
      }
    } else if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      kind = /CanActivate|CanMatch|CanDeactivate|ResolveFn|CanActivateChild/.test(typeText)
        ? 'guard'
        : /Interceptor/.test(typeText)
          ? 'interceptor'
          : 'function'
      meta.signature = shorten(
        `(${init.parameters.map((parameter) => parameter.getText(sourceFile)).join(', ')})${init.type ? `: ${init.type.getText(sourceFile)}` : ''}`,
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
        members = init.properties.map((property) => ({
          name: property.name ? nameText(property.name, sourceFile) : '...',
          kind: 'prop',
          summary: shorten(property.getText(sourceFile)),
          cmp: squashSpaces(property.getText(sourceFile)),
          range: lineRange(property, sourceFile)
        }))
      } else if (init && ts.isArrayLiteralExpression(init)) {
        members = init.elements.map((element, i) => {
          let itemName = `[${i}]`
          if (ts.isObjectLiteralExpression(element)) {
            const itemProps = objectLiteralProps(element, sourceFile)
            if (itemProps.path) itemName = `path: ${itemProps.path.getText(sourceFile)}`
            else if (itemProps.name) itemName = `name: ${itemProps.name.getText(sourceFile)}`
          }
          return {
            name: itemName,
            kind: 'item',
            summary: shorten(element.getText(sourceFile)),
            cmp: squashSpaces(element.getText(sourceFile)),
            range: lineRange(element, sourceFile)
          }
        })
      }
    }
    if (typeText) meta.type = shorten(typeText, 120)
    return { kind, meta, members }
  }

  function testSymbols(statement, sourceFile) {
    // top-level describe(...) blocks -> symbol with nested it(...) titles as members
    const call = statement.expression
    const describeCallee = calleeName(call)
    if (!/^(describe|fdescribe|xdescribe|describe\.each|describe\.skip|describe\.only)$/.test(describeCallee)) return null
    const title =
      call.arguments[0] && ts.isStringLiteralLike(call.arguments[0])
        ? call.arguments[0].text
        : (call.arguments[0]?.getText(sourceFile) ?? '')
    const members = []
    const visit = (node, prefix) => {
      if (ts.isCallExpression(node)) {
        const callee = calleeName(node)
        const firstArgument = node.arguments[0]
        const titleText =
          firstArgument && ts.isStringLiteralLike(firstArgument) ? firstArgument.text : (firstArgument?.getText(sourceFile) ?? '')
        if (/^(it|fit|xit|test|it\.each|test\.each)$/.test(callee)) {
          members.push({
            name: `${prefix}${titleText}`,
            kind: 'test',
            summary: `${prefix}${titleText}`,
            cmp: squashSpaces(node.getText(sourceFile)),
            range: lineRange(node, sourceFile)
          })
          return
        }
        if (/^(describe|fdescribe|xdescribe|describe\.each)$/.test(callee) && node !== call) {
          ts.forEachChild(node, (child) => visit(child, `${prefix}${titleText} › `))
          return
        }
      }
      ts.forEachChild(node, (child) => visit(child, prefix))
    }
    ts.forEachChild(call, (child) => visit(child, ''))
    return { name: `describe: ${title}`, kind: 'describe', members }
  }

  // Cucumber step definitions (Given/When/Then) and Cypress custom commands at the top level.
  function e2eSymbol(statement, sourceFile) {
    const call = statement.expression
    const callee = call.expression.getText(sourceFile)
    const firstArgument = call.arguments[0]
    const title =
      firstArgument && ts.isStringLiteralLike(firstArgument)
        ? firstArgument.text
        : firstArgument
          ? shorten(firstArgument.getText(sourceFile), 90)
          : ''
    if (/^(Given|When|Then|And|But|Step|defineStep)$/.test(callee)) return { name: `${callee} ${title}`, kind: 'step', members: [] }
    if (/^Cypress\.Commands\.(add|overwrite|addQuery)$/.test(callee))
      return { name: `cy.${title}`, kind: 'command', meta: { call: callee }, members: [] }
    return null
  }

  function analyzeTypeScript(src, filePath) {
    const sourceFile = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const symbols = []
    const imports = []
    const reexports = []
    const addSymbol = (symbol, node) => {
      symbol.range = lineRange(node, sourceFile)
      symbol.cmp = squashSpaces(fullText(node, sourceFile))
      symbol.exported = isExported(node)
      symbols.push(symbol)
    }
    for (const statement of sourceFile.statements) {
      if (ts.isImportDeclaration(statement)) {
        const spec = statement.moduleSpecifier.text
        const names = []
        const importClause = statement.importClause
        if (importClause?.name) names.push('default')
        if (importClause?.namedBindings) {
          if (ts.isNamespaceImport(importClause.namedBindings)) names.push('*')
          else for (const element of importClause.namedBindings.elements) names.push((element.propertyName ?? element.name).text)
        }
        const typeOnly =
          !!importClause?.isTypeOnly ||
          (importClause?.namedBindings &&
            ts.isNamedImports(importClause.namedBindings) &&
            importClause.namedBindings.elements.length > 0 &&
            importClause.namedBindings.elements.every((element) => element.isTypeOnly))
        imports.push({ spec, names, typeOnly: !!typeOnly })
      } else if (ts.isExportDeclaration(statement)) {
        if (statement.moduleSpecifier) {
          const names =
            statement.exportClause && ts.isNamedExports(statement.exportClause)
              ? statement.exportClause.elements.map((element) => ({
                  local: (element.propertyName ?? element.name).text,
                  exported: element.name.text
                }))
              : '*'
          reexports.push({ spec: statement.moduleSpecifier.text, names, typeOnly: statement.isTypeOnly })
          addSymbol(
            {
              name: `export ${statement.isTypeOnly ? 'type ' : ''}from '${statement.moduleSpecifier.text}'`,
              kind: 're-export',
              members:
                names === '*'
                  ? [{ name: '*', kind: 'name', summary: '*', cmp: '*' }]
                  : names.map((exportName) => ({
                      name: exportName.exported,
                      kind: 'name',
                      summary:
                        exportName.local === exportName.exported ? exportName.exported : `${exportName.local} as ${exportName.exported}`,
                      cmp: `${exportName.local}:${exportName.exported}`
                    }))
            },
            statement
          )
        } else {
          addSymbol({ name: `export { … }`, kind: 'export-list', members: [] }, statement)
        }
      } else if (ts.isInterfaceDeclaration(statement)) {
        const extendsText = statement.heritageClauses?.map((clause) => clause.getText(sourceFile)).join(' ') ?? ''
        addSymbol(
          {
            name: statement.name.text,
            kind: 'interface',
            meta: extendsText ? { extends: extendsText } : {},
            members: typeMembers(statement.members, sourceFile)
          },
          statement
        )
      } else if (ts.isTypeAliasDeclaration(statement)) {
        let members = []
        const collect = (typeNode) => {
          if (ts.isTypeLiteralNode(typeNode)) members.push(...typeMembers(typeNode.members, sourceFile))
          else if (ts.isIntersectionTypeNode(typeNode)) typeNode.types.forEach(collect)
          else if (ts.isParenthesizedTypeNode(typeNode)) collect(typeNode.type)
        }
        collect(statement.type)
        if (!members.length && ts.isUnionTypeNode(statement.type)) {
          members = statement.type.types.map((unionMember) => ({
            name: unionMember.getText(sourceFile),
            kind: 'variant',
            summary: shorten(unionMember.getText(sourceFile)),
            cmp: squashSpaces(unionMember.getText(sourceFile))
          }))
        }
        addSymbol(
          {
            name: statement.name.text,
            kind: 'type',
            meta: members.length ? {} : { type: shorten(statement.type.getText(sourceFile), 200) },
            members
          },
          statement
        )
      } else if (ts.isEnumDeclaration(statement)) {
        addSymbol(
          {
            name: statement.name.text,
            kind: 'enum',
            members: statement.members.map((member) => ({
              name: nameText(member.name, sourceFile),
              kind: 'member',
              summary: shorten(member.getText(sourceFile)),
              cmp: squashSpaces(member.getText(sourceFile)),
              range: lineRange(member, sourceFile)
            }))
          },
          statement
        )
      } else if (ts.isClassDeclaration(statement)) {
        const classInfo = classSymbol(statement, sourceFile)
        addSymbol({ name: statement.name?.text ?? 'default class', ...classInfo }, statement)
      } else if (ts.isFunctionDeclaration(statement)) {
        addSymbol(
          {
            name: statement.name?.text ?? 'default function',
            kind: 'function',
            meta: {
              signature: shorten(
                `(${statement.parameters.map((parameter) => parameter.getText(sourceFile)).join(', ')})${statement.type ? `: ${statement.type.getText(sourceFile)}` : ''}`,
                200
              )
            },
            members: []
          },
          statement
        )
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const variableInfo = variableSymbol(declaration, statement, sourceFile)
          const symbol = { name: nameText(declaration.name, sourceFile), ...variableInfo }
          // one statement may declare several names; give each the statement range
          addSymbol(symbol, statement.declarationList.declarations.length === 1 ? statement : declaration)
          if (statement.declarationList.declarations.length > 1) symbol.exported = isExported(statement)
        }
      } else if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) {
        const callSymbol = testSymbols(statement, sourceFile) ?? e2eSymbol(statement, sourceFile)
        if (callSymbol) addSymbol(callSymbol, statement)
        else
          unclassified.push({
            file: filePath,
            what: `top-level call ${calleeName(statement.expression) || '(expression)'} at line ${lineRange(statement, sourceFile)[0]}`
          })
      } else if (ts.isExportAssignment(statement)) {
        addSymbol({ name: 'export default', kind: 'const', members: [] }, statement)
      } else if (ts.isModuleDeclaration(statement)) {
        addSymbol({ name: nameText(statement.name, sourceFile), kind: 'namespace', members: [] }, statement)
      } else if (statement.kind !== ts.SyntaxKind.EmptyStatement) {
        unclassified.push({ file: filePath, what: `${ts.SyntaxKind[statement.kind]} at line ${lineRange(statement, sourceFile)[0]}` })
      }
    }
    // de-duplicate names (e.g. two describe blocks with the same title)
    const seen = new Map()
    for (const symbol of symbols) {
      const baseName = symbol.name
      const count = seen.get(baseName) ?? 0
      seen.set(baseName, count + 1)
      if (count) symbol.name = `${baseName} #${count + 1}`
    }
    return { symbols, imports, reexports }
  }

  function diffMembers(baseMembers = [], headMembers = []) {
    const baseByName = new Map(baseMembers.map((member) => [member.name, member]))
    const headByName = new Map(headMembers.map((member) => [member.name, member]))
    const out = []
    for (const member of headMembers) {
      const baseMember = baseByName.get(member.name)
      if (!baseMember) out.push({ name: member.name, kind: member.kind, status: 'added', head: member.summary, headRange: member.range })
      else if (baseMember.cmp !== member.cmp) {
        const sigChanged = baseMember.sig !== undefined && member.sig !== undefined && baseMember.sig !== member.sig
        out.push({
          name: member.name,
          kind: member.kind,
          status: baseMember.summary !== member.summary || sigChanged ? 'type-changed' : 'body-changed',
          base: baseMember.summary,
          head: member.summary,
          headRange: member.range,
          baseRange: baseMember.range,
          ...(sigChanged ? { baseSig: baseMember.sig, headSig: member.sig } : {}),
          ...(member.priv ? { priv: true } : {})
        })
      } else out.push({ name: member.name, kind: member.kind, status: 'unchanged', head: member.summary, headRange: member.range })
    }
    for (const member of baseMembers)
      if (!headByName.has(member.name))
        out.push({ name: member.name, kind: member.kind, status: 'removed', base: member.summary, baseRange: member.range })
    return out
  }

  function diffSymbols(baseAnalysis, headAnalysis) {
    const baseByName = new Map((baseAnalysis?.symbols ?? []).map((symbol) => [symbol.name, symbol]))
    const headByName = new Map((headAnalysis?.symbols ?? []).map((symbol) => [symbol.name, symbol]))
    const symbolChanges = []
    for (const symbol of headAnalysis?.symbols ?? []) {
      const baseSymbol = baseByName.get(symbol.name)
      const members = diffMembers(baseSymbol?.members, symbol.members)
      const status = !baseSymbol ? 'added' : baseSymbol.cmp === symbol.cmp ? 'unchanged' : 'changed'
      const metaChanges = []
      if (baseSymbol)
        for (const metaKey of new Set([...Object.keys(baseSymbol.meta ?? {}), ...Object.keys(symbol.meta ?? {})])) {
          const baseValue = JSON.stringify(baseSymbol.meta?.[metaKey])
          const headValue = JSON.stringify(symbol.meta?.[metaKey])
          if (baseValue !== headValue) metaChanges.push({ key: metaKey, base: baseSymbol.meta?.[metaKey], head: symbol.meta?.[metaKey] })
        }
      symbolChanges.push({
        name: symbol.name,
        kind: baseSymbol && baseSymbol.kind !== symbol.kind ? `${baseSymbol.kind}→${symbol.kind}` : symbol.kind,
        status,
        exported: symbol.exported,
        meta: symbol.meta ?? {},
        metaChanges,
        members: status === 'added' ? members : members,
        headRange: symbol.range,
        baseRange: baseSymbol?.range
      })
    }
    for (const symbol of baseAnalysis?.symbols ?? []) {
      if (headByName.has(symbol.name)) continue
      symbolChanges.push({
        name: symbol.name,
        kind: symbol.kind,
        status: 'removed',
        exported: symbol.exported,
        meta: symbol.meta ?? {},
        metaChanges: [],
        members: diffMembers(symbol.members, []),
        baseRange: symbol.range
      })
    }
    return symbolChanges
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
  const inHead = (filePath) => headTree.has(filePath)
  function resolveFile(filePath) {
    filePath = path.posix.normalize(filePath).replace(/^\.\//, '')
    if (filePath.startsWith('../')) return null
    for (const candidate of [
      filePath,
      `${filePath}.ts`,
      `${filePath}.tsx`,
      `${filePath}.mts`,
      `${filePath}.d.ts`,
      `${filePath}/index.ts`,
      `${filePath}/index.tsx`,
      `${filePath}.json`
    ])
      if (inHead(candidate)) return candidate
    for (const [jsExtension, tsExtension] of [
      [/\.js$/, '.ts'],
      [/\.js$/, '.tsx'],
      [/\.mjs$/, '.mts'],
      [/\.jsx$/, '.tsx']
    ])
      if (jsExtension.test(filePath) && inHead(filePath.replace(jsExtension, tsExtension)))
        return filePath.replace(jsExtension, tsExtension)
    return null
  }
  /** One tsconfig's `paths`, with targets made repo-relative. */
  function pathsOf(configPath, seen = new Set()) {
    if (seen.has(configPath) || seen.size > 8) return null
    seen.add(configPath)
    const config = parseJsonc(configPath, readAt(head, configPath))
    if (!config) return null
    const dir = path.posix.dirname(configPath)
    const compilerOptions = config.compilerOptions ?? {}
    if (compilerOptions.paths) {
      const baseDir = compilerOptions.baseUrl ? path.posix.join(dir, compilerOptions.baseUrl) : dir
      return Object.entries(compilerOptions.paths).map(([alias, targets]) => [
        alias,
        (Array.isArray(targets) ? targets : [targets]).map((target) => path.posix.normalize(path.posix.join(baseDir, target)))
      ])
    }
    // inherited through "extends" (a relative file; package configs are not followed)
    for (const extended of [].concat(config.extends ?? [])) {
      if (typeof extended !== 'string' || !extended.startsWith('.')) continue
      let target = path.posix.normalize(path.posix.join(dir, extended))
      if (!target.endsWith('.json')) target += '.json'
      if (inHead(target)) return pathsOf(target, seen)
    }
    return null
  }
  const aliasTable = (entries) => {
    const exact = new Map()
    const wildcards = []
    for (const [alias, targets] of entries ?? []) {
      if (alias.endsWith('*')) wildcards.push([alias.slice(0, -1), targets.map((target) => target.replace(/\*$/, ''))])
      else exact.set(alias, targets)
    }
    wildcards.sort((left, right) => right[0].length - left[0].length)
    return { exact, wild: wildcards }
  }
  const tsconfigName = headTree.has('tsconfig.base.json') ? 'tsconfig.base.json' : 'tsconfig.json'
  const rootAliases = aliasTable(pathsOf(tsconfigName))
  // nested configs that define their own paths (one git grep), scoped to their folder, deepest first
  const scopedAliases = (tryGit('grep', '-l', '--no-color', '"paths"', head, '--', '*/tsconfig*.json') ?? '')
    .split('\n')
    .map((line) => line.trim().replace(`${head}:`, ''))
    .filter((configPath) => configPath && configPath !== tsconfigName && configPath.includes('/') && !configPath.includes('node_modules/'))
    .map((configPath) => ({ dir: path.posix.dirname(configPath), table: aliasTable(pathsOf(configPath)) }))
    .filter((scoped) => scoped.table.exact.size || scoped.table.wild.length)
    .sort((left, right) => right.dir.length - left.dir.length)
  // workspace packages by name: `"name": "…"` of every package.json at head, in one git grep
  const workspacePackages = new Map()
  for (const line of (
    tryGit('grep', '-n', '-m1', '--no-color', '-E', '^[[:space:]]*"name"[[:space:]]*:', head, '--', 'package.json', '*/package.json') ?? ''
  ).split('\n')) {
    const match = /^[^:]+:(.*package\.json):\d+:\s*"name"\s*:\s*"([^"]+)"/.exec(line)
    if (!match || match[1].includes('node_modules/')) continue
    const dir = path.posix.dirname(match[1])
    if (!workspacePackages.has(match[2])) workspacePackages.set(match[2], { dir: dir === '.' ? '' : dir, json: undefined })
  }
  // declared npm dependencies (root package.json and the importing file's own package), not workspace ones
  const declaredDependencies = (json) =>
    Object.entries({
      ...(json?.dependencies ?? {}),
      ...(json?.devDependencies ?? {}),
      ...(json?.peerDependencies ?? {}),
      ...(json?.optionalDependencies ?? {})
    })
      .filter(([, version]) => !String(version).startsWith('workspace:'))
      .map(([name]) => name)
  const rootDependencies = new Set(declaredDependencies(parseJsonc('package.json', readAt(head, 'package.json'))))
  const packagesByDepth = [...workspacePackages.values()]
    .filter((workspacePackage) => workspacePackage.dir)
    .sort((left, right) => right.dir.length - left.dir.length)
  function isDeclaredDependency(fromFile, name) {
    if (rootDependencies.has(name)) return true
    const ownPackage = packagesByDepth.find((workspacePackage) => fromFile.startsWith(`${workspacePackage.dir}/`))
    if (!ownPackage) return false
    if (ownPackage.json === undefined)
      ownPackage.json = parseJsonc('package.json', readAt(head, path.posix.join(ownPackage.dir, 'package.json'))) ?? null
    return declaredDependencies(ownPackage.json).includes(name)
  }
  const workspaceScopes = new Set([...workspacePackages.keys()].filter((name) => name.startsWith('@')).map((name) => name.split('/')[0]))
  const conditionValues = (value) =>
    typeof value === 'string'
      ? [value]
      : value && typeof value === 'object' && !Array.isArray(value)
        ? Object.values(value).flatMap(conditionValues)
        : Array.isArray(value)
          ? value.flatMap(conditionValues)
          : []
  const entryFiles = new Set()
  function packageEntry(workspacePackage, subpath) {
    if (workspacePackage.json === undefined)
      workspacePackage.json = parseJsonc('package.json', readAt(head, path.posix.join(workspacePackage.dir, 'package.json'))) ?? null
    const j = workspacePackage.json ?? {}
    const key = subpath ? `./${subpath}` : '.'
    const candidates = []
    const exportsField = j.exports
    if (typeof exportsField === 'string' && !subpath) candidates.push(exportsField)
    else if (exportsField && typeof exportsField === 'object') {
      let target = exportsField[key]
      if (target === undefined && !subpath && !Object.keys(exportsField).some((exportKey) => exportKey.startsWith('.')))
        target = exportsField
      if (target === undefined)
        for (const [exportKey, exportTarget] of Object.entries(exportsField))
          if (exportKey.endsWith('*') && key.startsWith(exportKey.slice(0, -1)))
            target = JSON.parse(
              JSON.stringify(exportTarget)
                .split('*')
                .join(key.slice(exportKey.length - 1))
            )
      candidates.push(...conditionValues(target))
    }
    if (!subpath) candidates.push(j.types, j.typings, j.module, j.main)
    const candidatePaths = candidates.filter((candidate) => typeof candidate === 'string')
    // TypeScript sources before .d.ts / built files
    candidatePaths.sort(
      (left, right) => Number(!/\.tsx?$/.test(left) || /\.d\.ts$/.test(left)) - Number(!/\.tsx?$/.test(right) || /\.d\.ts$/.test(right))
    )
    const found = (() => {
      for (const candidate of candidatePaths) {
        const entryPath = path.posix.join(workspacePackage.dir, candidate)
        const hit =
          resolveFile(entryPath) ??
          resolveFile(entryPath.replace(/\.d\.ts$|\.(c|m)?js$/, '')) ??
          resolveFile(
            path.posix
              .join(workspacePackage.dir, candidate.replace(/^(\.\/)?(dist|build|lib|out)\//, ''))
              .replace(/\.d\.ts$|\.(c|m)?js$/, '')
          )
        if (hit) return hit
      }
      return (
        resolveFile(path.posix.join(workspacePackage.dir, subpath || 'src/index')) ??
        (subpath
          ? resolveFile(path.posix.join(workspacePackage.dir, 'src', subpath))
          : resolveFile(path.posix.join(workspacePackage.dir, 'index')))
      )
    })()
    if (found) entryFiles.add(found)
    return found
  }

  function resolveViaAliases(table, spec) {
    const hit = table.exact.get(spec)
    if (hit)
      for (const target of hit) {
        const resolved = resolveFile(target)
        if (resolved) return resolved
      }
    for (const [prefix, targets] of table.wild)
      if (spec.startsWith(prefix))
        for (const target of targets) {
          const resolved = resolveFile(target + spec.slice(prefix.length))
          if (resolved) return resolved
        }
    return null
  }
  const aliasMatches = (table, spec) => table.exact.has(spec) || table.wild.some(([prefix]) => spec.startsWith(prefix))
  const NODE_BUILTIN =
    /^(node:|(assert|buffer|child_process|crypto|events|fs|http|https|net|os|path|process|stream|timers|tty|url|util|worker_threads|zlib)(\/|$))/
  /** Internal imports that resolved to nothing: `file → spec`. */
  const unresolvedByKey = new Map()
  function resolveImport(spec, fromFile) {
    if (spec.startsWith('.')) {
      const resolved = resolveFile(path.posix.join(path.posix.dirname(fromFile), spec))
      if (!resolved) unresolvedByKey.set(`${fromFile}|${spec}`, { file: fromFile, spec, why: 'relative path not in the head commit' })
      return resolved
    }
    if (NODE_BUILTIN.test(spec)) return null
    for (const scoped of scopedAliases)
      if (fromFile.startsWith(`${scoped.dir}/`)) {
        const resolved = resolveViaAliases(scoped.table, spec)
        if (resolved) return resolved
      }
    const rootResolved = resolveViaAliases(rootAliases, spec)
    if (rootResolved) return rootResolved
    const parts = spec.split('/')
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
    const subpath = parts.slice(spec.startsWith('@') ? 2 : 1).join('/')
    const workspacePackage = workspacePackages.get(name)
    if (workspacePackage) {
      const entry = packageEntry(workspacePackage, subpath)
      if (entry) return entry
      unresolvedByKey.set(`${fromFile}|${spec}`, {
        file: fromFile,
        spec,
        why: `workspace package ${name} (${workspacePackage.dir || '.'}) has no source entry for ${subpath ? `./${subpath}` : 'its main export'}`
      })
      return null
    }
    if (
      aliasMatches(rootAliases, spec) ||
      scopedAliases.some((scoped) => fromFile.startsWith(`${scoped.dir}/`) && aliasMatches(scoped.table, spec))
    )
      unresolvedByKey.set(`${fromFile}|${spec}`, { file: fromFile, spec, why: 'tsconfig path alias matches, but no file at its target' })
    else if (spec.startsWith('@') && workspaceScopes.has(parts[0]) && !isDeclaredDependency(fromFile, name))
      unresolvedByKey.set(`${fromFile}|${spec}`, { file: fromFile, spec, why: `no workspace package or tsconfig path named ${name}` })
    return null // an npm package
  }
  const headAnalysisCache = new Map()
  function analyzeAtHead(filePath) {
    if (!headAnalysisCache.has(filePath)) {
      const src = readAt(head, filePath)
      headAnalysisCache.set(filePath, src != null && /\.tsx?$/.test(filePath) ? analyzeTypeScript(src, filePath) : null)
    }
    return headAnalysisCache.get(filePath)
  }
  // Follow barrel re-exports to the file that declares `name`.
  function definingFile(file, name, depth = 0) {
    const analysis = analyzeAtHead(file)
    if (!analysis || depth > 6) return file
    if (analysis.symbols.some((symbol) => symbol.name === name && symbol.kind !== 're-export')) return file
    for (const reexport of analysis.reexports) {
      const target = resolveImport(reexport.spec, file)
      if (!target) continue
      if (reexport.names === '*') {
        const targetAnalysis = analyzeAtHead(target)
        const has =
          targetAnalysis &&
          (targetAnalysis.symbols.some((symbol) => symbol.name === name && symbol.kind !== 're-export') || targetAnalysis.reexports.length)
        if (has) {
          const definingPath = definingFile(target, name, depth + 1)
          const definingAnalysis = analyzeAtHead(definingPath)
          if (definingAnalysis?.symbols.some((symbol) => symbol.name === name && symbol.kind !== 're-export')) return definingPath
        }
      } else {
        const hit = reexport.names.find((reexportName) => reexportName.exported === name)
        if (hit) return definingFile(target, hit.local, depth + 1)
      }
    }
    return file
  }

  // ---------- analyse each file ----------
  const byPath = new Map(files.map((file) => [file.path, file]))
  const edges = []
  const externalNodes = new Map()
  const addEdge = (from, toPath, kind, names) => {
    if (toPath === from.path) return
    let target = byPath.get(toPath)
    if (!target) {
      if (!externalNodes.has(toPath)) {
        const project = projectOf(toPath)
        externalNodes.set(toPath, {
          id: `u${externalNodes.size}`,
          path: toPath,
          project: project,
          category: 'unchanged',
          status: 'unchanged',
          add: 0,
          del: 0,
          lang: languageOf(toPath),
          test: isTest(toPath),
          names: new Set()
        })
      }
      target = externalNodes.get(toPath)
      names?.forEach((name) => target.names.add(name))
    }
    const existing = edges.find((edge) => edge.from === from.id && edge.to === target.id && edge.kind === kind)
    if (existing) names?.forEach((name) => existing.names.includes(name) || existing.names.push(name))
    else edges.push({ from: from.id, to: target.id, kind, names: [...(names ?? [])] })
  }

  const selectorOwners = new Map()
  for (const file of files) {
    file.symbols = []
    // files-only mode (no TypeScript compiler found): line counts, diffs and categories, no symbols or imports
    if (file.lang !== 'ts' || file.binary || !ts) continue
    const baseSource = file.oldPath ? readAt(mergeBase, file.oldPath) : null
    const headSource = file.status !== 'deleted' ? readAt(head, file.path) : null
    const baseAnalysis = baseSource != null ? analyzeTypeScript(baseSource, file.oldPath) : null
    const headFileAnalysis = headSource != null ? analyzeAtHead(file.path) : null
    file.symbols = diffSymbols(baseAnalysis, headFileAnalysis)
    if (headFileAnalysis) {
      for (const importInfo of headFileAnalysis.imports) {
        const target = resolveImport(importInfo.spec, file.path)
        if (!target) continue
        const kind = importInfo.typeOnly ? 'type-import' : 'import'
        const isBarrel = /(^|\/)index\.ts$/.test(target) || analyzeAtHead(target)?.reexports.length
        if (isBarrel && !input.showBarrels && importInfo.names.length && !importInfo.names.includes('*')) {
          const groups = new Map()
          for (const name of importInfo.names) {
            const definingPath = definingFile(target, name)
            if (!groups.has(definingPath)) groups.set(definingPath, [])
            groups.get(definingPath).push(name)
          }
          for (const [definingPath, names] of groups)
            addEdge(
              file,
              definingPath,
              kind,
              names.map((name) => `${name} (via ${importInfo.spec})`)
            )
        } else addEdge(file, target, kind, importInfo.names)
      }
      for (const reexport of headFileAnalysis.reexports) {
        const target = resolveImport(reexport.spec, file.path)
        if (target) addEdge(file, target, 're-export', reexport.names === '*' ? ['*'] : reexport.names.map((name) => name.exported))
      }
      for (const symbol of file.symbols) {
        for (const asset of symbol.meta?.assets ?? []) {
          const assetPath = resolveFile(path.posix.join(path.posix.dirname(file.path), asset))
          if (assetPath) addEdge(file, assetPath, 'asset', [asset])
        }
        if (symbol.meta?.selector)
          for (const selector of symbol.meta.selector.split(',')) selectorOwners.set(selector.trim(), { file: file, name: symbol.name })
      }
    }
  }
  // template -> component by element selector (changed components only)
  for (const file of files) {
    if (!['html', 'ts'].includes(file.lang) || file.test || file.status === 'deleted') continue
    const src = readAt(head, file.path) ?? ''
    for (const [selector, owner] of selectorOwners) {
      if (!/^[a-z][\w-]*$/.test(selector) || owner.file === file) continue
      if (new RegExp(`<${selector}[\\s>/]`).test(src)) {
        edges.push({ from: file.id, to: owner.file.id, kind: 'uses', names: [`<${selector}> (${owner.name})`] })
      }
    }
  }
  // symbols removed in one file and added in another: mark as moved
  for (const file of files)
    for (const symbol of file.symbols) {
      if (symbol.status !== 'removed' && symbol.status !== 'added') continue
      const other = files.find(
        (otherFile) =>
          otherFile !== file &&
          otherFile.symbols.some(
            (candidate) => candidate.name === symbol.name && candidate.status === (symbol.status === 'removed' ? 'added' : 'removed')
          )
      )
      if (other) symbol.meta = { ...symbol.meta, [symbol.status === 'removed' ? 'movedTo' : 'movedFrom']: other.path }
    }
  const externalFiles = [...externalNodes.values()].map((externalNode) => ({ ...externalNode, names: [...externalNode.names] }))
  // ---------- change kinds per block (core/tags.ts) ----------
  for (const file of files) {
    const baseText = file.oldPath && !file.binary ? readAt(mergeBase, file.oldPath) : null
    const headText = file.status !== 'deleted' && !file.binary ? readAt(head, file.path) : null
    // a library entry: index.ts / public-api.ts, or the source entry of a workspace package
    const entry = entryFiles.has(file.path) || /(^|\/)(index|public[-_]api)\.ts$/.test(file.path)
    file.tags = tagFile(file, { ts, baseText, headText, entry, rules: input.tagRules ?? DEFAULT_TAG_RULES })
  }
  const unresolved = [...unresolvedByKey.values()]
    .filter((entry) => byPath.has(entry.file))
    .sort((left, right) => left.file.localeCompare(right.file) || left.spec.localeCompare(right.spec))

  // ---------- review order ----------
  const reviewRank = (file) => {
    if (file.test) return 90
    if (file.lang === 'md') return 95
    if (file.stories) return 88
    const columnRank = columnWeight[file.category] ?? 80
    const symbolKinds = file.symbols.map((symbol) => symbol.kind).join(' ')
    if (file.lang === 'ts' && /\/index\.ts$/.test(file.path)) return columnRank + 1
    if (file.lang === 'ts' && /interface|type|enum/.test(symbolKinds) && !/component|service|class/.test(symbolKinds))
      return Math.min(columnRank, 2)
    if (/service|effects|reducer|selector|action/.test(symbolKinds)) return Math.min(columnRank + 2, 15)
    if (/guard|routes|providers/.test(symbolKinds)) return 35
    if (file.lang === 'ts' && /component/.test(symbolKinds)) return columnRank + 3
    if (file.lang === 'html') return columnRank + 5
    if (file.lang === 'scss') return columnRank + 6
    if (file.stories) return 88
    return columnRank + 4
  }
  // within a role, dependencies first (topological by import edges)
  const dependencies = new Map(files.map((file) => [file.id, new Set()]))
  for (const edge of edges)
    if (dependencies.has(edge.from) && dependencies.has(edge.to) && edge.kind !== 'uses') dependencies.get(edge.from).add(edge.to)
  const depthById = new Map()
  const dependencyDepth = (id, seen = new Set()) => {
    if (depthById.has(id)) return depthById.get(id)
    if (seen.has(id)) return 0
    seen.add(id)
    let maxDepth = 0
    for (const dependencyId of dependencies.get(id) ?? []) maxDepth = Math.max(maxDepth, dependencyDepth(dependencyId, seen) + 1)
    depthById.set(id, maxDepth)
    return maxDepth
  }
  const order = [...files].sort(
    (left, right) =>
      reviewRank(left) - reviewRank(right) || dependencyDepth(left.id) - dependencyDepth(right.id) || left.path.localeCompare(right.path)
  )
  order.forEach((file, i) => (file.order = i + 1))

  for (const file of files)
    if (file.rule === 'no rule matched')
      unclassified.push({ file: file.path, what: `no layout rule matched: column "${file.category}" (project ${file.project.name})` })

  // ---------- verification against git diff --stat ----------
  const totals = {
    files: files.length,
    add: files.reduce((sum, file) => sum + file.add, 0),
    del: files.reduce((sum, file) => sum + file.del, 0)
  }
  const shortstatMatch = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(shortstat)
  const statCheck = {
    shortstat,
    ok:
      !!shortstatMatch &&
      Number(shortstatMatch[1]) === totals.files &&
      Number(shortstatMatch[2] ?? 0) === totals.add &&
      Number(shortstatMatch[3] ?? 0) === totals.del
  }
  let hunkLineCheck = true
  for (const file of files) {
    const addedLines = (file.hunks ?? []).flatMap((hunk) => hunk.lines).filter((line) => line[0] === '+').length
    const deletedLines = (file.hunks ?? []).flatMap((hunk) => hunk.lines).filter((line) => line[0] === '-').length
    if (!file.binary && (addedLines !== file.add || deletedLines !== file.del)) {
      hunkLineCheck = false
      unclassified.push({
        file: file.path,
        what: `parsed hunks +${addedLines}/-${deletedLines} differ from numstat +${file.add}/-${file.del}`
      })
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
    categories: categories,
    // columns in review order (weight), for the order hint
    layoutColumns: [...layout.columns].sort((left, right) => left[2] - right[2]),
    layout: {
      id: layout.id,
      label: layout.label,
      cols: layout.cols,
      why: input.layout?.why ?? 'default layout',
      warnings: input.layout?.warnings ?? []
    },
    files: files.map((file) => ({ ...file, project: file.project.name, projectRoot: file.project.root })),
    external: externalFiles.map((externalNode) => ({
      ...externalNode,
      project: externalNode.project.name,
      projectRoot: externalNode.project.root
    })),
    edges,
    unresolved,
    unclassified
  }
}
