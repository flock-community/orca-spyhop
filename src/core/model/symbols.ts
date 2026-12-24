// @ts-nocheck -- walks the AST of the workspace's own TypeScript compiler, which is loaded at run time (untyped here).
// The symbols of one TypeScript file: classes (Angular components, services, …), functions, consts
// (NgRx actions, reducers, selectors, routes, signal stores), interfaces, types, enums, test blocks,
// Cucumber steps and Cypress commands, each with members and a comparable text, plus its imports and
// re-exports. Top-level statements it cannot place go to `unclassified`.

/**
 * @param ts the TypeScript compiler module
 * @param unclassified collects `{ file, what }` for top-level statements that are not symbols
 */
export function createSymbolAnalyzer(ts, unclassified) {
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

  return { analyzeTypeScript }
}
