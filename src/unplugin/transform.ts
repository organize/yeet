import generate from '@babel/generator'
import { parse } from '@babel/parser'
import traverse, { type NodePath } from '@babel/traverse'
import * as t from '@babel/types'

export type YeetTransformOptions = {
  moduleNames?: readonly string[]
  streamModuleNames?: readonly string[]
}

export type YeetTransformResult = {
  code: string
  map: unknown
  optimized: number
  bailed: number
}

type CombinatorName = 'either' | 'validate' | 'firstOf' | 'collect'
type EitherIntrinsicName =
  | 'attempt'
  | 'ensure'
  | 'ensureNotNull'
  | 'left'
  | 'right'
type HelperKey = 'raise' | 'left' | 'right'
type StreamItemHelperName = 'chunks' | 'lines' | 'ndjson' | 'sse'

type HelperIds = {
  readonly ids: Map<HelperKey, t.Identifier>
  readonly declaration: t.ImportDeclaration
}

type TransformState = {
  readonly moduleNames: readonly string[]
  readonly streamModuleNames: readonly string[]
  readonly helpers: Map<string, HelperIds>
  optimized: number
  bailed: number
}

type YieldRewrite = {
  readonly path: NodePath<t.YieldExpression>
  readonly statement: NodePath<t.Statement>
  readonly replacement: t.Expression
  readonly prelude: t.Statement[]
  readonly removeStatement?: boolean
}

type EitherParameter = {
  readonly raiseName?: string
}

type EitherIntrinsicCall = {
  readonly name: EitherIntrinsicName
  readonly call: NodePath<t.CallExpression>
  readonly arguments: readonly t.Expression[]
}

const FLOW_MODULE = '@big-time/yeet/flow'
const DEFAULT_MODULE_NAMES = ['@big-time/yeet', 'yeet', FLOW_MODULE]
const DEFAULT_STREAM_MODULE_NAMES = ['@big-time/yeet/stream', 'yeet/stream']
const COMBINATOR_NAMES = new Set<CombinatorName>([
  'either',
  'validate',
  'firstOf',
  'collect',
])
const EITHER_INTRINSIC_NAMES = new Set<EitherIntrinsicName>([
  'attempt',
  'ensure',
  'ensureNotNull',
  'left',
  'right',
])
const STREAM_ITEM_HELPERS = new Set<StreamItemHelperName>([
  'chunks',
  'lines',
  'ndjson',
  'sse',
])
const HELPER_IMPORTS = {
  raise: 'raise',
  left: 'left',
  right: 'right',
} satisfies Record<HelperKey, string>
const MAYBE_COMBINATOR = /\b(?:either|validate|firstOf|collect)\b/

export function transformYeet(
  code: string,
  id: string,
  options: YeetTransformOptions = {},
): YeetTransformResult | null {
  if (!MAYBE_COMBINATOR.test(code)) return null

  const ast = parse(code, {
    sourceType: 'module',
    sourceFilename: id,
    plugins: /\.[cm]?ts$/i.test(id) ? ['typescript'] : ['typescript', 'jsx'],
  })

  const state: TransformState = {
    moduleNames: options.moduleNames ?? DEFAULT_MODULE_NAMES,
    streamModuleNames: options.streamModuleNames ?? DEFAULT_STREAM_MODULE_NAMES,
    helpers: new Map(),
    optimized: 0,
    bailed: 0,
  }

  traverse(ast, {
    CallExpression(path) {
      const target = getYeetCombinatorImport(path, state.moduleNames)
      if (target === undefined) return

      const ok = lowerCombinatorCall(path, target, state)
      if (ok) state.optimized++
      else state.bailed++
    },
  })

  if (state.optimized === 0) return null

  const output = generate(
    ast.program,
    {
      sourceMaps: true,
      sourceFileName: id,
      jsescOption: { minimal: true },
    },
    code,
  )

  return {
    code: output.code,
    map: output.map,
    optimized: state.optimized,
    bailed: state.bailed,
  }
}

function getYeetCombinatorImport(
  path: NodePath<t.CallExpression>,
  moduleNames: readonly string[],
): { readonly name: CombinatorName; readonly source: string } | undefined {
  if (!path.get('callee').isIdentifier()) return undefined
  const callee = path.get('callee') as NodePath<t.Identifier>
  const binding = path.scope.getBinding(callee.node.name)
  const bindingPath = binding?.path
  if (!bindingPath?.isImportSpecifier()) return undefined

  const imported = bindingPath.node.imported
  const name = t.isIdentifier(imported) ? imported.name : imported.value
  if (!isCombinatorName(name)) return undefined

  const declaration = bindingPath.parentPath
  if (!declaration.isImportDeclaration()) return undefined

  const source = declaration.node.source.value
  return moduleNames.includes(source) ? { name, source } : undefined
}

function isCombinatorName(name: string): name is CombinatorName {
  return COMBINATOR_NAMES.has(name as CombinatorName)
}

function getEitherIntrinsicCall(
  path: NodePath<t.YieldExpression>,
  source: string,
  raiseName: string | undefined,
): EitherIntrinsicCall | 'settled' | undefined {
  if (!path.node.delegate) return undefined
  const argument = path.get('argument')
  if (!argument.isExpression()) return undefined

  const input = skipTransparentExpressionPath(argument)
  const awaited = input.isAwaitExpression()
  const expression = input.isAwaitExpression()
    ? skipTransparentExpressionPath(input.get('argument'))
    : input
  if (!expression.isCallExpression()) return undefined
  const callee = expression.get('callee')
  if (!callee.isIdentifier()) return undefined

  const name = getImportedName(callee, source)
  // Keep the runtime call for dispatch or ownership. These results are
  // already settled, so they cannot be lazy attempts.
  if (
    name === 'recover' ||
    (awaited && (name === 'deadline' || name === 'retry' || name === 'scoped'))
  )
    return 'settled'
  if (awaited) {
    // Only inline a proven thunk. A promise or an arbitrary value selects a
    // different raise overload and must still go through the runtime.
    const fn = path.getFunctionParent()
    const injected =
      raiseName !== undefined &&
      callee.node.name === raiseName &&
      callee.scope.getBinding(raiseName) === fn?.scope.getBinding(raiseName)
    const [work] = expression.node.arguments
    if (
      !fn?.node.async ||
      (!injected && name !== 'raise') ||
      expression.node.arguments.length !== 1 ||
      !(t.isArrowFunctionExpression(work) || t.isFunctionExpression(work))
    )
      return undefined
    return { name: 'attempt', call: expression, arguments: [work] }
  }
  if (
    name === undefined ||
    !EITHER_INTRINSIC_NAMES.has(name as EitherIntrinsicName)
  ) {
    return undefined
  }

  const intrinsic = name as EitherIntrinsicName
  const expectedArguments =
    intrinsic === 'ensure' || intrinsic === 'ensureNotNull' ? 2 : 1
  if (intrinsic === 'attempt') {
    if (
      !path.getFunctionParent()?.node.async ||
      ![1, 2].includes(expression.node.arguments.length)
    )
      return undefined
  } else if (expression.node.arguments.length !== expectedArguments)
    return undefined

  const args: t.Expression[] = []
  for (const input of expression.node.arguments) {
    if (!t.isExpression(input)) return undefined
    args.push(input)
  }

  return { name: intrinsic, call: expression, arguments: args }
}

function getImportedName(
  path: NodePath<t.Identifier>,
  source: string,
): string | undefined {
  const bindingPath = path.scope.getBinding(path.node.name)?.path
  if (!bindingPath?.isImportSpecifier()) return undefined

  const declaration = bindingPath.parentPath
  if (!declaration.isImportDeclaration()) return undefined
  const imported = bindingPath.node.imported
  const name = t.isIdentifier(imported) ? imported.name : imported.value
  const from = declaration.node.source.value
  if (from === source) return name
  // The root re-exports the sequential helpers from /flow.
  if (
    (source === FLOW_MODULE && from === '@big-time/yeet') ||
    (source === '@big-time/yeet' && from === FLOW_MODULE)
  )
    return name
  if (
    (name === 'left' || name === 'right') &&
    DEFAULT_MODULE_NAMES.includes(source) &&
    from ===
      (source === FLOW_MODULE ? '@big-time/yeet/result' : `${source}/result`)
  )
    return name
  return undefined
}

function lowerCombinatorCall(
  callPath: NodePath<t.CallExpression>,
  target: { readonly name: CombinatorName; readonly source: string },
  state: TransformState,
): boolean {
  const [callback] = callPath.get('arguments')
  if (callback?.isFunctionExpression() && needsGeneratorFrame(callback))
    return false

  switch (target.name) {
    case 'either':
      return lowerEitherCall(callPath, target.source, state)
    case 'validate':
      return lowerValidateCall(callPath, target.source, state)
    case 'firstOf':
      return lowerFirstOfCall(callPath, target.source, state)
    case 'collect':
      return lowerCollectCall(callPath)
  }
}

// These callbacks are rewritten as parameterless arrows. Keep the generator
// when user code observes its frame or can override a short-circuit in finally.
function needsGeneratorFrame(fn: NodePath<t.FunctionExpression>): boolean {
  for (const binding of Object.values(fn.scope.bindings)) {
    if (binding.kind !== 'param') continue
    if (
      !binding.constant ||
      binding.referencePaths.some((ref) => ref.getFunctionParent() !== fn)
    )
      return true
  }

  let needed = false
  fn.traverse({
    Function(path) {
      if (!path.isArrowFunctionExpression()) path.skip()
    },
    MetaProperty(path) {
      if (path.node.meta.name === 'new') {
        needed = true
        path.stop()
      }
    },
    ThisExpression(path) {
      needed = true
      path.stop()
    },
    ReferencedIdentifier(path) {
      if (path.node.name === 'arguments') {
        needed = true
        path.stop()
      }
    },
    TryStatement(path) {
      const finalizer = path.get('finalizer')
      if (!finalizer.isBlockStatement()) return
      finalizer.traverse({
        Function(inner) {
          inner.skip()
        },
        'ReturnStatement|YieldExpression|BreakStatement|ContinueStatement'(
          inner,
        ) {
          needed = true
          inner.stop()
        },
      })
      if (needed) path.stop()
    },
  })
  return needed
}

// Keep the boundary outside user try/finally blocks so local catches
// run first. Accumulators must remain visible when the body fails.
function captureDefects(
  path: NodePath<t.FunctionExpression>,
  left: t.Identifier | undefined,
  errors?: t.Identifier,
  values?: t.Identifier,
): void {
  const cause = path.scope.generateUidIdentifier('cause')
  const defect = t.objectExpression([
    t.objectProperty(t.identifier('_tag'), t.stringLiteral('Rejected')),
    t.objectProperty(t.identifier('cause'), t.cloneNode(cause)),
  ])
  const body = path.node.body.body
  const statements = body.splice(0)
  const recovery: t.Statement[] = []
  if (errors) {
    const target = values
      ? t.cloneNode(errors)
      : t.assignmentExpression(
          '??=',
          t.cloneNode(errors),
          t.arrayExpression([]),
        )
    recovery.push(
      t.expressionStatement(
        t.callExpression(t.memberExpression(target, t.identifier('push')), [
          defect,
        ]),
      ),
    )
  }
  recovery.push(
    t.returnStatement(
      values && errors
        ? collectedObject(errors, values)
        : t.callExpression(t.cloneNode(left!), [
            errors ? t.cloneNode(errors) : defect,
          ]),
    ),
  )
  body.push(
    t.tryStatement(
      t.blockStatement(statements),
      t.catchClause(cause, t.blockStatement(recovery)),
    ),
  )
}

function lowerEitherCall(
  callPath: NodePath<t.CallExpression>,
  source: string,
  state: TransformState,
): boolean {
  const args = callPath.get('arguments')
  if (args.length !== 1) return false

  const fnPath = args[0]
  if (!fnPath?.isFunctionExpression()) return false
  if (!fnPath.node.generator) return false
  if (fnPath.node.id !== null) return false
  if (fnPath.node.params.length > 1) return false

  const parameter = parseEitherParameter(fnPath)
  if (parameter === undefined) return false
  const raiseName = parameter.raiseName
  if (!isSafeEitherGenerator(fnPath, raiseName, state.streamModuleNames)) {
    return false
  }

  const programPath = callPath.scope.getProgramParent().path
  if (!programPath.isProgram()) return false

  const helper = (key: HelperKey) =>
    getHelper(ensureHelpers(programPath, source, state, [key]), key)
  const rightHelper = helper('right')
  rewriteYieldExpressions(fnPath, source, raiseName, () => helper('left'))
  rewriteRaiseReferences(fnPath, raiseName, () => helper('raise'))
  rewriteEitherReturns(fnPath, rightHelper)
  appendFallthroughReturn(fnPath, rightHelper)
  captureDefects(fnPath, helper('left'))

  const body = fnPath.node.body
  const iife = t.callExpression(
    t.arrowFunctionExpression([], body, fnPath.node.async),
    [],
  )
  callPath.replaceWith(iife)
  return true
}

function lowerValidateCall(
  callPath: NodePath<t.CallExpression>,
  source: string,
  state: TransformState,
): boolean {
  const args = callPath.get('arguments')
  if (args.length !== 1) return false

  const fnPath = args[0]
  if (!fnPath?.isFunctionExpression()) return false
  if (!fnPath.node.generator || fnPath.node.async) return false
  if (fnPath.node.id !== null) return false
  if (fnPath.node.params.length > 1) return false

  const checkParam = fnPath.get('params')[0]
  if (checkParam !== undefined && !checkParam.isIdentifier()) return false
  const checkName = checkParam?.isIdentifier()
    ? checkParam.node.name
    : undefined
  if (!isSafeValidateGenerator(fnPath, checkName)) return false

  const programPath = callPath.scope.getProgramParent().path
  if (!programPath.isProgram()) return false

  const helpers = ensureHelpers(programPath, source, state, ['left', 'right'])
  const leftHelper = getHelper(helpers, 'left')
  const rightHelper = getHelper(helpers, 'right')
  const errors = fnPath.scope.generateUidIdentifier('yeetErrors')

  rewriteValidateYields(fnPath, checkName, errors)
  rewriteFinalizingReturns(fnPath, (ret) =>
    finishWithErrors(ret, errors, leftHelper, rightHelper),
  )
  fnPath.node.body.body.push(
    t.returnStatement(
      finishWithErrors(
        t.unaryExpression('void', t.numericLiteral(0)),
        errors,
        leftHelper,
        rightHelper,
      ),
    ),
  )

  captureDefects(fnPath, leftHelper, errors)
  fnPath.node.body.body.unshift(
    t.variableDeclaration('let', [t.variableDeclarator(t.cloneNode(errors))]),
  )
  callPath.replaceWith(
    t.callExpression(t.arrowFunctionExpression([], fnPath.node.body), []),
  )
  return true
}

function lowerFirstOfCall(
  callPath: NodePath<t.CallExpression>,
  source: string,
  state: TransformState,
): boolean {
  const args = callPath.get('arguments')
  if (args.length !== 1) return false

  const fnPath = args[0]
  if (!fnPath?.isFunctionExpression()) return false
  if (!fnPath.node.generator || fnPath.node.async) return false
  if (fnPath.node.id !== null) return false
  if (fnPath.node.params.length !== 0) return false
  if (!isSafeYieldStatementGenerator(fnPath, false)) return false

  const programPath = callPath.scope.getProgramParent().path
  if (!programPath.isProgram()) return false

  const helpers = ensureHelpers(programPath, source, state, ['left', 'right'])
  const leftHelper = getHelper(helpers, 'left')
  const rightHelper = getHelper(helpers, 'right')
  const errors = fnPath.scope.generateUidIdentifier('yeetErrors')

  rewriteFirstOfYields(fnPath, errors, rightHelper)
  rewriteFinalizingReturns(fnPath, (ret) =>
    finishWithErrors(ret, errors, leftHelper, rightHelper),
  )
  fnPath.node.body.body.push(
    t.returnStatement(
      finishWithErrors(
        t.unaryExpression('void', t.numericLiteral(0)),
        errors,
        leftHelper,
        rightHelper,
      ),
    ),
  )

  captureDefects(fnPath, leftHelper, errors)
  fnPath.node.body.body.unshift(
    t.variableDeclaration('let', [t.variableDeclarator(t.cloneNode(errors))]),
  )
  callPath.replaceWith(
    t.callExpression(t.arrowFunctionExpression([], fnPath.node.body), []),
  )
  return true
}

function lowerCollectCall(callPath: NodePath<t.CallExpression>): boolean {
  const args = callPath.get('arguments')
  if (args.length !== 1) return false

  const fnPath = args[0]
  if (!fnPath?.isFunctionExpression()) return false
  if (!fnPath.node.generator || fnPath.node.async) return false
  if (fnPath.node.id !== null) return false
  if (fnPath.node.params.length !== 0) return false
  if (!isSafeYieldStatementGenerator(fnPath, false)) return false

  const errors = fnPath.scope.generateUidIdentifier('yeetErrors')
  const values = fnPath.scope.generateUidIdentifier('yeetValues')

  rewriteCollectYields(fnPath, errors, values)
  rewriteCollectReturns(fnPath, errors, values)
  fnPath.node.body.body.push(t.returnStatement(collectedObject(errors, values)))
  captureDefects(fnPath, undefined, errors, values)

  fnPath.node.body.body.unshift(
    t.variableDeclaration('const', [
      t.variableDeclarator(t.cloneNode(errors), t.arrayExpression([])),
    ]),
    t.variableDeclaration('const', [
      t.variableDeclarator(t.cloneNode(values), t.arrayExpression([])),
    ]),
  )
  callPath.replaceWith(
    t.callExpression(t.arrowFunctionExpression([], fnPath.node.body), []),
  )
  return true
}

function parseEitherParameter(
  fnPath: NodePath<t.FunctionExpression>,
): EitherParameter | undefined {
  const parameter = fnPath.get('params')[0]
  if (parameter === undefined) return {}
  if (parameter.isIdentifier()) return { raiseName: parameter.node.name }
  if (!parameter.isObjectPattern()) return undefined

  const properties = parameter.get('properties')
  if (properties.length !== 1) return undefined
  const property = properties[0]
  if (!property?.isObjectProperty() || property.node.computed) return undefined

  const key = property.get('key')
  const value = property.get('value')
  if (!key.isIdentifier({ name: 'raise' }) || !value.isIdentifier()) {
    return undefined
  }

  return { raiseName: value.node.name }
}

function isSafeEitherGenerator(
  fnPath: NodePath<t.FunctionExpression>,
  raiseName: string | undefined,
  streamModuleNames: readonly string[],
): boolean {
  const raiseBinding =
    raiseName === undefined ? undefined : fnPath.scope.getBinding(raiseName)
  let safe = true

  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    Identifier(path: NodePath<t.Identifier>) {
      if (!safe) return

      if (
        raiseName !== undefined &&
        path.node.name === raiseName &&
        path.scope.getBinding(raiseName)?.path === path &&
        path !== raiseBinding?.path
      ) {
        safe = false
        path.stop()
        return
      }

      if (
        raiseBinding !== undefined &&
        path.node.name === raiseName &&
        path !== raiseBinding.path &&
        !raiseBinding.path.isAncestor(path) &&
        path.isReferenced() &&
        path.scope.getBinding(raiseName) === raiseBinding &&
        !isAllowedRaiseReference(path)
      ) {
        safe = false
        path.stop()
      }
    },
    YieldExpression(path: NodePath<t.YieldExpression>) {
      if (!isLowerableYield(path, streamModuleNames)) {
        safe = false
        path.stop()
      }
    },
  })

  return safe
}

function isSafeValidateGenerator(
  fnPath: NodePath<t.FunctionExpression>,
  checkName: string | undefined,
): boolean {
  const checkBinding =
    checkName === undefined ? undefined : fnPath.scope.getBinding(checkName)
  let safe = true

  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    Identifier(path: NodePath<t.Identifier>) {
      if (!safe) return

      if (
        checkName !== undefined &&
        path.node.name === checkName &&
        path.scope.getBinding(checkName)?.path === path &&
        path !== checkBinding?.path
      ) {
        safe = false
        path.stop()
        return
      }

      if (
        checkBinding !== undefined &&
        path.node.name === checkName &&
        path.isReferenced() &&
        path.scope.getBinding(checkName) === checkBinding &&
        !isAllowedCheckReference(path)
      ) {
        safe = false
        path.stop()
      }
    },
    YieldExpression(path: NodePath<t.YieldExpression>) {
      if (!isValidateYield(path, checkBinding)) {
        safe = false
        path.stop()
      }
    },
  })

  return safe
}

function isSafeYieldStatementGenerator(
  fnPath: NodePath<t.FunctionExpression>,
  delegate: boolean,
): boolean {
  let safe = true

  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    YieldExpression(path: NodePath<t.YieldExpression>) {
      const argument = path.node.argument
      if (
        path.node.delegate !== delegate ||
        argument === null ||
        argument === undefined ||
        !isDirectYieldExpressionStatement(path)
      ) {
        safe = false
        path.stop()
      }
    },
  })

  return safe
}

function isValidateYield(
  path: NodePath<t.YieldExpression>,
  checkBinding: ReturnType<
    NodePath<t.FunctionExpression>['scope']['getBinding']
  >,
): boolean {
  if (checkBinding === undefined) return false
  const argument = path.node.argument
  if (!path.node.delegate || !t.isCallExpression(argument)) return false
  if (argument.arguments.length !== 1) return false

  const input = argument.arguments[0]
  if (!t.isExpression(input) || !isPlausibleEitherExpression(input)) {
    return false
  }

  const callee = argument.callee
  if (!t.isIdentifier(callee)) return false
  const callPath = path.get('argument')
  if (!callPath.isCallExpression()) return false
  const calleePath = callPath.get('callee')
  if (!calleePath.isIdentifier()) return false
  if (calleePath.scope.getBinding(callee.name) !== checkBinding) return false

  return isDirectLowerableYieldPosition(path, path.getStatementParent())
}

function isAllowedCheckReference(path: NodePath<t.Identifier>): boolean {
  const call = path.parentPath
  if (!call.isCallExpression({ callee: path.node })) return false
  const parent = call.parentPath
  return parent.isYieldExpression() && parent.node.delegate
}

function isDirectYieldExpressionStatement(
  path: NodePath<t.YieldExpression>,
): boolean {
  const statement = path.getStatementParent()
  if (!statement.inList) return false
  if (!statement.isExpressionStatement()) return false
  return statement.get('expression') === path
}

function isLowerableYield(
  path: NodePath<t.YieldExpression>,
  streamModuleNames: readonly string[],
): boolean {
  const argument = path.node.argument
  if (!path.node.delegate || argument === null || argument === undefined) {
    return false
  }
  const argumentPath = path.get('argument')
  if (
    (!argumentPath.isExpression() ||
      !isPlausibleEitherExpressionPath(argumentPath)) &&
    !isProvenStreamItemYield(path, argument, streamModuleNames)
  ) {
    return false
  }

  const statement = path.getStatementParent()
  return isDirectLowerableYieldPosition(path, statement)
}

function isPlausibleEitherExpression(node: t.Expression): boolean {
  const expression = skipTransparentExpressionNode(node)
  if (t.isCallExpression(expression)) return true
  if (
    t.isAwaitExpression(expression) &&
    t.isCallExpression(expression.argument)
  ) {
    return true
  }
  return false
}

// A nested sequential flow can close over a parent scope. Its lazy
// operations must be delegated to, never read as an already settled Either.
function isScopeOperation(callee: NodePath, seen: Set<t.Identifier>): boolean {
  if (callee.isMemberExpression()) {
    const { computed, property } = callee.node
    if (computed && !t.isStringLiteral(property)) return true
    const name = t.isIdentifier(property)
      ? property.name
      : t.isStringLiteral(property)
        ? property.value
        : undefined
    return name === 'acquire' || name === 'spawn'
  }
  if (!callee.isIdentifier()) return false
  const name = callee.node.name
  if (name === 'acquire' || name === 'spawn') return true
  const binding = callee.scope.getBinding(name)
  if (!binding?.path.isVariableDeclarator() || seen.has(binding.identifier))
    return false
  const declaration = binding.path
  // A destructured callee can rename either operation. Avoid guessing
  // which object supplied it or what its iterator protocol is.
  if (t.isObjectPattern(declaration.node.id)) return true
  seen.add(binding.identifier)
  const init = getConstBindingInitializer(declaration)
  return (
    init !== undefined &&
    isScopeOperation(skipTransparentExpressionPath(init), seen)
  )
}

function isPlausibleEitherExpressionPath(
  path: NodePath<t.Expression>,
  seen: Set<t.Identifier> = new Set(),
): boolean {
  const expression = skipTransparentExpressionPath(path)
  if (expression.isCallExpression())
    return !isScopeOperation(expression.get('callee'), seen)

  if (expression.isAwaitExpression()) {
    const argument = expression.get('argument')
    if (!argument.isExpression()) return false
    return isPlausibleEitherExpressionPath(argument, seen)
  }

  if (!expression.isIdentifier()) return false
  const binding = expression.scope.getBinding(expression.node.name)
  if (
    binding === undefined ||
    binding.kind !== 'const' ||
    !binding.constant ||
    seen.has(binding.identifier)
  ) {
    return false
  }

  const initializer = getConstBindingInitializer(binding.path)
  if (initializer === undefined) return false

  seen.add(binding.identifier)
  return isPlausibleEitherExpressionPath(initializer, seen)
}

function getConstBindingInitializer(
  bindingPath: NodePath<t.Node>,
): NodePath<t.Expression> | undefined {
  let declarator: NodePath<t.VariableDeclarator>
  if (bindingPath.isVariableDeclarator()) {
    declarator = bindingPath
  } else {
    if (!bindingPath.isIdentifier()) return undefined
    const parent = bindingPath.parentPath
    if (!parent.isVariableDeclarator() || parent.node.id !== bindingPath.node) {
      return undefined
    }
    declarator = parent
  }

  if (!declarator.get('id').isIdentifier()) return undefined
  const declaration = declarator.parentPath
  if (
    !declaration.isVariableDeclaration() ||
    declaration.node.kind !== 'const'
  ) {
    return undefined
  }

  const initializer = declarator.get('init')
  return initializer.isExpression() ? initializer : undefined
}

function isProvenStreamItemYield(
  path: NodePath<t.YieldExpression>,
  node: t.Expression,
  streamModuleNames: readonly string[],
): boolean {
  const expression = skipTransparentExpressionNode(node)
  if (!t.isIdentifier(expression)) return false

  const binding = path.scope.getBinding(expression.name)
  return binding === undefined
    ? false
    : isStreamForOfBinding(binding.path, streamModuleNames)
}

function isStreamForOfBinding(
  bindingPath: NodePath<t.Node>,
  streamModuleNames: readonly string[],
): boolean {
  let declarator: NodePath<t.VariableDeclarator>
  if (bindingPath.isVariableDeclarator()) {
    declarator = bindingPath
  } else {
    if (!bindingPath.isIdentifier()) return false

    const parent = bindingPath.parentPath
    if (!parent.isVariableDeclarator()) return false
    if (parent.get('id') !== bindingPath) return false
    declarator = parent
  }

  if (!declarator.get('id').isIdentifier()) return false

  const declaration = declarator.parentPath
  if (!declaration.isVariableDeclaration()) return false
  if (declaration.node.kind !== 'const') return false

  const forOf = declaration.parentPath
  if (!forOf.isForOfStatement()) return false
  if (!forOf.node.await) return false
  if (forOf.get('left') !== declaration) return false

  return isStreamItemSource(forOf.get('right'), streamModuleNames)
}

function isStreamItemSource(
  path: NodePath<t.Expression>,
  streamModuleNames: readonly string[],
  seen: Set<t.Identifier> = new Set(),
): boolean {
  const expression = skipTransparentExpressionPath(path)
  if (expression.isIdentifier()) {
    const binding = expression.scope.getBinding(expression.node.name)
    if (
      binding?.kind !== 'const' ||
      !binding.constant ||
      seen.has(binding.identifier)
    )
      return false
    const initializer = getConstBindingInitializer(binding.path)
    if (initializer === undefined) return false
    seen.add(binding.identifier)
    return isStreamItemSource(initializer, streamModuleNames, seen)
  }
  if (!expression.isCallExpression()) return false

  const callee = expression.get('callee')
  if (!callee.isIdentifier()) return false

  const bindingPath = expression.scope.getBinding(callee.node.name)?.path
  if (!bindingPath?.isImportSpecifier()) return false

  const imported = bindingPath.node.imported
  const name = t.isIdentifier(imported) ? imported.name : imported.value
  if (!STREAM_ITEM_HELPERS.has(name as StreamItemHelperName)) return false

  const declaration = bindingPath.parentPath
  return (
    declaration.isImportDeclaration() &&
    streamModuleNames.includes(declaration.node.source.value)
  )
}

function skipTransparentExpressionNode(node: t.Expression): t.Expression {
  if (
    t.isTSAsExpression(node) ||
    t.isTSSatisfiesExpression(node) ||
    t.isTSNonNullExpression(node)
  ) {
    return skipTransparentExpressionNode(node.expression)
  }
  if (t.isParenthesizedExpression(node)) {
    return skipTransparentExpressionNode(node.expression)
  }
  return node
}

function skipTransparentExpressionPath(
  path: NodePath<t.Expression>,
): NodePath<t.Expression> {
  let current: NodePath<any> = path
  while (
    current.isTSAsExpression() ||
    current.isTSSatisfiesExpression() ||
    current.isTSNonNullExpression() ||
    current.isParenthesizedExpression()
  ) {
    current = current.get('expression') as NodePath<any>
  }
  return current as NodePath<t.Expression>
}

function isDirectLowerableYieldPosition(
  path: NodePath<t.YieldExpression>,
  statement: NodePath<t.Statement>,
): boolean {
  if (!statement.inList) return false

  const expression = skipTransparentParents(path)
  const parent = expression.parentPath
  // oxlint-disable-next-line typescript/no-unnecessary-condition
  if (parent === null) return false

  if (statement.isExpressionStatement()) {
    return parent === statement && statement.get('expression') === expression
  }

  if (statement.isReturnStatement() || statement.isThrowStatement()) {
    return parent === statement
  }

  if (statement.isVariableDeclaration()) {
    return (
      statement.node.declarations.length === 1 &&
      parent.isVariableDeclarator() &&
      parent.parentPath === statement &&
      parent.get('init') === expression
    )
  }

  if (statement.isIfStatement()) return statement.get('test') === expression
  if (statement.isSwitchStatement()) {
    return statement.get('discriminant') === expression
  }

  return false
}

function skipTransparentParents(path: NodePath<any>): NodePath<any> {
  let current = path
  while (
    current.parentPath.isTSAsExpression() ||
    current.parentPath.isTSSatisfiesExpression() ||
    current.parentPath.isTSNonNullExpression() ||
    current.parentPath.isParenthesizedExpression()
  ) {
    current = current.parentPath
  }
  return current
}

function isAllowedRaiseReference(path: NodePath<t.Identifier>): boolean {
  const member = path.parentPath
  if (
    member.isMemberExpression() &&
    member.get('object') === path &&
    !member.node.computed &&
    t.isIdentifier(member.node.property, { name: 'capture' })
  ) {
    const call = member.parentPath
    return call.isCallExpression({ callee: member.node })
  }

  const call = path.parentPath
  if (!call.isCallExpression({ callee: path.node })) return false

  const parent = call.parentPath
  if (parent.isReturnStatement()) return true

  if (!parent.isAwaitExpression()) return false
  const maybeYield = parent.parentPath
  return maybeYield.isYieldExpression() && maybeYield.node.delegate
}

function ensureHelpers(
  programPath: NodePath<t.Program>,
  source: string,
  state: TransformState,
  keys: readonly HelperKey[],
): HelperIds {
  const existing = state.helpers.get(source)
  if (existing !== undefined) {
    for (const key of keys) ensureHelper(existing, programPath, key)
    return existing
  }

  const declaration = t.importDeclaration([], t.stringLiteral(source))
  const helpers = { ids: new Map<HelperKey, t.Identifier>(), declaration }
  for (const key of keys) ensureHelper(helpers, programPath, key)

  programPath.unshiftContainer('body', declaration)
  state.helpers.set(source, helpers)
  return helpers
}

function ensureHelper(
  helpers: HelperIds,
  programPath: NodePath<t.Program>,
  key: HelperKey,
): void {
  if (helpers.ids.has(key)) return

  const local = programPath.scope.generateUidIdentifier(
    `yeet${capitalize(key)}`,
  )
  helpers.ids.set(key, local)
  helpers.declaration.specifiers.push(
    t.importSpecifier(local, t.identifier(HELPER_IMPORTS[key])),
  )
}

function getHelper(helpers: HelperIds, key: HelperKey): t.Identifier {
  const helper = helpers.ids.get(key)
  if (helper === undefined) {
    throw new Error(`Missing yeet transform helper: ${key}`)
  }
  return helper
}

function capitalize(value: string): string {
  return value[0]!.toUpperCase() + value.slice(1)
}

function rewriteRaiseReferences(
  fnPath: NodePath<t.FunctionExpression>,
  raiseName: string | undefined,
  raiseHelper: () => t.Identifier,
): void {
  if (raiseName === undefined) return
  const raiseBinding = fnPath.scope.getBinding(raiseName)
  if (raiseBinding === undefined) return

  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    Identifier(path: NodePath<t.Identifier>) {
      if (path === raiseBinding.path || raiseBinding.path.isAncestor(path)) {
        return
      }
      if (
        path.isReferencedIdentifier({ name: raiseName }) &&
        path.scope.getBinding(raiseName) === raiseBinding
      ) {
        path.replaceWith(t.cloneNode(raiseHelper()))
      }
    },
  })
}

function rewriteYieldExpressions(
  fnPath: NodePath<t.FunctionExpression>,
  source: string,
  raiseName: string | undefined,
  leftHelper: () => t.Identifier,
): void {
  const rewrites: YieldRewrite[] = []

  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    YieldExpression(path: NodePath<t.YieldExpression>) {
      const statement = path.getStatementParent()
      const argument = path.node.argument
      // oxlint-disable-next-line typescript/no-unnecessary-condition
      if (statement === null || argument === null) return
      rewrites.push(
        buildEitherYieldRewrite(
          path,
          statement,
          source,
          raiseName,
          leftHelper,
          fnPath.node.async,
        ),
      )
    },
  })

  const byStatement = new Map<NodePath<t.Statement>, t.Statement[]>()
  const removedStatements = new Set<NodePath<t.Statement>>()
  for (const rewrite of rewrites) {
    if (rewrite.removeStatement) removedStatements.add(rewrite.statement)
    else rewrite.path.replaceWith(rewrite.replacement)

    const statements = byStatement.get(rewrite.statement)
    if (statements === undefined) {
      byStatement.set(rewrite.statement, [...rewrite.prelude])
    } else {
      statements.push(...rewrite.prelude)
    }
  }

  for (const [statement, prelude] of byStatement) {
    statement.insertBefore(prelude)
    if (removedStatements.has(statement)) statement.remove()
  }
}

// A guard factory or mapper can itself fail. Capture that failure before
// any surrounding user catch, just as the corresponding runtime step does.
function mappedFailure(
  path: NodePath<t.YieldExpression>,
  left: t.Identifier,
  expression: t.Expression,
): t.TryStatement {
  const cause = path.scope.generateUidIdentifier('defect')
  const fail = (value: t.Expression) =>
    generatedReturn(t.callExpression(t.cloneNode(left), [value]))
  return t.tryStatement(
    t.blockStatement([fail(expression)]),
    t.catchClause(
      cause,
      t.blockStatement([
        fail(
          t.objectExpression([
            t.objectProperty(t.identifier('_tag'), t.stringLiteral('Rejected')),
            t.objectProperty(t.identifier('cause'), t.cloneNode(cause)),
          ]),
        ),
      ]),
    ),
  )
}

// Capture both arguments before entering the try. Only invoking the thunk
// and awaiting its result belong to the rejection boundary.
function buildAttemptRewrite(
  path: NodePath<t.YieldExpression>,
  statement: NodePath<t.Statement>,
  work: t.Expression,
  mapper: t.Expression | undefined,
  left: t.Identifier,
): YieldRewrite {
  const thunk = path.scope.generateUidIdentifier('work')
  const cause = path.scope.generateUidIdentifier('cause')
  const value = path.scope.generateUidIdentifier('value')
  const prelude: t.Statement[] = [constDeclaration(thunk, work)]
  let failure: t.Expression = t.objectExpression([
    t.objectProperty(t.identifier('_tag'), t.stringLiteral('Rejected')),
    t.objectProperty(t.identifier('cause'), t.cloneNode(cause)),
  ])
  if (mapper) {
    const onReject = path.scope.generateUidIdentifier('onReject')
    prelude.push(constDeclaration(onReject, mapper))
    failure = t.conditionalExpression(
      t.binaryExpression(
        '===',
        t.cloneNode(onReject),
        t.unaryExpression('void', t.numericLiteral(0)),
      ),
      failure,
      t.callExpression(t.cloneNode(onReject), [t.cloneNode(cause)]),
    )
  }
  const discard = isDirectYieldExpressionStatement(path)
  const call = t.awaitExpression(t.callExpression(t.cloneNode(thunk), []))
  if (!discard)
    prelude.push(
      t.variableDeclaration('let', [t.variableDeclarator(t.cloneNode(value))]),
    )
  prelude.push(
    t.tryStatement(
      t.blockStatement([
        t.expressionStatement(
          discard
            ? call
            : t.assignmentExpression('=', t.cloneNode(value), call),
        ),
      ]),
      t.catchClause(
        cause,
        t.blockStatement([
          mapper
            ? mappedFailure(path, left, failure)
            : generatedReturn(t.callExpression(t.cloneNode(left), [failure])),
        ]),
      ),
    ),
  )
  return {
    path,
    statement,
    replacement: value,
    removeStatement: discard,
    prelude,
  }
}

function buildEitherYieldRewrite(
  path: NodePath<t.YieldExpression>,
  statement: NodePath<t.Statement>,
  source: string,
  raiseName: string | undefined,
  leftHelper: () => t.Identifier,
  asyncGenerator: boolean,
): YieldRewrite {
  const intrinsic = getEitherIntrinsicCall(path, source, raiseName)
  if (intrinsic === undefined || intrinsic === 'settled') {
    const argument = path.node.argument
    if (argument === null || argument === undefined) {
      throw new Error('Missing lowerable yield argument')
    }

    const temp = path.scope.generateUidIdentifier('yeet')
    // A wrapper or const binding can hide an attempt from import analysis.
    // Evaluate the expression once and run only lazy async steps.
    const lazy = asyncGenerator && intrinsic !== 'settled'
    const input = lazy ? path.scope.generateUidIdentifier('step') : temp
    const prelude: t.Statement[] = [constDeclaration(input, argument)]
    if (lazy) {
      prelude.push(
        constDeclaration(
          temp,
          t.conditionalExpression(
            t.binaryExpression(
              '===',
              member(input, '_tag'),
              t.stringLiteral('Attempt'),
            ),
            t.awaitExpression(t.callExpression(member(input, 'run'), [])),
            t.cloneNode(input),
          ),
        ),
      )
    }
    prelude.push(generatedLeftReturn(t.cloneNode(temp)))
    return {
      path,
      statement,
      replacement: asyncGenerator
        ? t.awaitExpression(member(temp, 'value'))
        : member(temp, 'value'),
      prelude,
    }
  }

  const first = intrinsic.arguments[0]
  if (first === undefined) throw new Error('Missing yeet intrinsic argument')

  if (intrinsic.name === 'attempt') {
    return buildAttemptRewrite(
      path,
      statement,
      first,
      intrinsic.arguments[1],
      leftHelper(),
    )
  }

  if (intrinsic.name === 'left') {
    const result = path.scope.generateUidIdentifier('yeetLeft')
    return {
      path,
      statement,
      replacement: t.unaryExpression('void', t.numericLiteral(0)),
      removeStatement: isDirectYieldExpressionStatement(path),
      prelude: [
        constDeclaration(result, t.cloneNode(intrinsic.call.node, true)),
        generatedReturn(t.cloneNode(result)),
      ],
    }
  }

  if (intrinsic.name === 'right') {
    const value = path.scope.generateUidIdentifier('yeetValue')
    return {
      path,
      statement,
      replacement: asyncGenerator
        ? t.awaitExpression(t.cloneNode(value))
        : t.cloneNode(value),
      prelude: [constDeclaration(value, t.cloneNode(first, true))],
    }
  }

  const second = intrinsic.arguments[1]
  if (second === undefined) {
    throw new Error('Missing yeet guard lowering helper')
  }

  const value = path.scope.generateUidIdentifier('yeetValue')
  const onFail = path.scope.generateUidIdentifier('yeetOnFail')
  const failure = t.callExpression(t.cloneNode(onFail), [])
  const fail = t.ifStatement(
    intrinsic.name === 'ensure'
      ? t.unaryExpression('!', t.cloneNode(value))
      : t.binaryExpression('==', t.cloneNode(value), t.nullLiteral()),
    t.blockStatement([mappedFailure(path, leftHelper(), failure)]),
  )

  return {
    path,
    statement,
    replacement:
      intrinsic.name === 'ensure'
        ? t.unaryExpression('void', t.numericLiteral(0))
        : asyncGenerator
          ? t.awaitExpression(t.cloneNode(value))
          : t.cloneNode(value),
    removeStatement:
      intrinsic.name === 'ensure' && isDirectYieldExpressionStatement(path),
    prelude: [
      t.variableDeclaration('const', [
        t.variableDeclarator(t.cloneNode(value), t.cloneNode(first, true)),
        t.variableDeclarator(t.cloneNode(onFail), t.cloneNode(second, true)),
      ]),
      fail,
    ],
  }
}

function constDeclaration(
  id: t.Identifier,
  value: t.Expression,
): t.VariableDeclaration {
  return t.variableDeclaration('const', [
    t.variableDeclarator(t.cloneNode(id), value),
  ])
}

function rewriteValidateYields(
  fnPath: NodePath<t.FunctionExpression>,
  checkName: string | undefined,
  errors: t.Identifier,
): void {
  if (checkName === undefined) return
  const rewrites: YieldRewrite[] = []

  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    YieldExpression(path: NodePath<t.YieldExpression>) {
      const statement = path.getStatementParent()
      const input = getValidateYieldInput(path)
      if (input === undefined) return

      const temp = path.scope.generateUidIdentifier('yeet')
      const prelude = [
        t.variableDeclaration('const', [
          t.variableDeclarator(t.cloneNode(temp), input),
        ]),
        generatedErrorPush(t.cloneNode(temp), errors),
      ]

      rewrites.push({
        path,
        statement,
        replacement: rightValueOrUndefined(temp),
        prelude,
      })
    },
  })

  for (const rewrite of rewrites) {
    rewrite.path.replaceWith(rewrite.replacement)
    rewrite.statement.insertBefore(rewrite.prelude)
  }
}

function rewriteFirstOfYields(
  fnPath: NodePath<t.FunctionExpression>,
  errors: t.Identifier,
  rightHelper: t.Identifier,
): void {
  const rewrites: {
    readonly statement: NodePath<t.Statement>
    readonly temp: t.Identifier
    readonly input: t.Expression
  }[] = []

  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    YieldExpression(path: NodePath<t.YieldExpression>) {
      const statement = path.getStatementParent()
      const input = path.node.argument
      if (input === null || input === undefined) return

      rewrites.push({
        statement,
        temp: path.scope.generateUidIdentifier('yeet'),
        input,
      })
    },
  })

  for (const rewrite of rewrites) {
    rewrite.statement.replaceWithMultiple([
      t.variableDeclaration('const', [
        t.variableDeclarator(t.cloneNode(rewrite.temp), rewrite.input),
      ]),
      generatedRightReturn(t.cloneNode(rewrite.temp), rightHelper),
      ...errorPushStatements(t.cloneNode(rewrite.temp), errors),
    ])
  }
}

function rewriteCollectYields(
  fnPath: NodePath<t.FunctionExpression>,
  errors: t.Identifier,
  values: t.Identifier,
): void {
  const rewrites: {
    readonly statement: NodePath<t.Statement>
    readonly temp: t.Identifier
    readonly input: t.Expression
  }[] = []

  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    YieldExpression(path: NodePath<t.YieldExpression>) {
      const statement = path.getStatementParent()
      const input = path.node.argument
      if (input === null || input === undefined) return

      rewrites.push({
        statement,
        temp: path.scope.generateUidIdentifier('yeet'),
        input,
      })
    },
  })

  for (const rewrite of rewrites) {
    rewrite.statement.replaceWithMultiple([
      t.variableDeclaration('const', [
        t.variableDeclarator(t.cloneNode(rewrite.temp), rewrite.input),
      ]),
      t.ifStatement(
        isTag(rewrite.temp, 'Left'),
        t.expressionStatement(callPush(errors, member(rewrite.temp, 'error'))),
        t.expressionStatement(callPush(values, member(rewrite.temp, 'value'))),
      ),
    ])
  }
}

function getValidateYieldInput(
  path: NodePath<t.YieldExpression>,
): t.Expression | undefined {
  const argument = path.node.argument
  if (!t.isCallExpression(argument)) return undefined
  const input = argument.arguments[0]
  return t.isExpression(input) ? input : undefined
}

function generatedLeftReturn(temp: t.Identifier): t.IfStatement {
  return t.ifStatement(
    t.binaryExpression(
      '===',
      t.memberExpression(t.cloneNode(temp), t.identifier('_tag')),
      t.stringLiteral('Left'),
    ),
    generatedReturn(t.cloneNode(temp)),
  )
}

function generatedReturn(argument: t.Expression): t.ReturnStatement {
  const statement = t.returnStatement(argument)
  ;(
    statement as t.ReturnStatement & { __yeetGenerated?: boolean }
  ).__yeetGenerated = true
  return statement
}

function generatedRightReturn(
  temp: t.Identifier,
  rightHelper: t.Identifier,
): t.IfStatement {
  const returnStatement = t.returnStatement(
    t.callExpression(t.cloneNode(rightHelper), [member(temp, 'value')]),
  )
  ;(
    returnStatement as t.ReturnStatement & { __yeetGenerated?: boolean }
  ).__yeetGenerated = true

  return t.ifStatement(isTag(temp, 'Right'), returnStatement)
}

function generatedErrorPush(
  temp: t.Identifier,
  errors: t.Identifier,
): t.IfStatement {
  return t.ifStatement(
    isTag(temp, 'Left'),
    t.blockStatement(errorPushStatements(temp, errors)),
  )
}

function errorPushStatements(
  temp: t.Identifier,
  errors: t.Identifier,
): t.Statement[] {
  return [
    t.ifStatement(
      t.binaryExpression(
        '===',
        t.cloneNode(errors),
        t.unaryExpression('void', t.numericLiteral(0)),
      ),
      t.expressionStatement(
        t.assignmentExpression('=', t.cloneNode(errors), t.arrayExpression([])),
      ),
    ),
    t.expressionStatement(callPush(errors, member(temp, 'error'))),
  ]
}

function rightValueOrUndefined(temp: t.Identifier): t.ConditionalExpression {
  return t.conditionalExpression(
    isTag(temp, 'Right'),
    member(temp, 'value'),
    t.unaryExpression('void', t.numericLiteral(0)),
  )
}

function isTag(temp: t.Identifier, tag: 'Left' | 'Right'): t.BinaryExpression {
  return t.binaryExpression('===', member(temp, '_tag'), t.stringLiteral(tag))
}

function member(object: t.Identifier, property: string): t.MemberExpression {
  return t.memberExpression(t.cloneNode(object), t.identifier(property))
}

function callPush(array: t.Identifier, value: t.Expression): t.CallExpression {
  return t.callExpression(
    t.memberExpression(t.cloneNode(array), t.identifier('push')),
    [value],
  )
}

function finishWithErrors(
  ret: t.Expression,
  errors: t.Identifier,
  leftHelper: t.Identifier,
  rightHelper: t.Identifier,
): t.ConditionalExpression {
  return t.conditionalExpression(
    t.binaryExpression(
      '===',
      t.cloneNode(errors),
      t.unaryExpression('void', t.numericLiteral(0)),
    ),
    t.callExpression(t.cloneNode(rightHelper), [ret]),
    t.callExpression(t.cloneNode(leftHelper), [t.cloneNode(errors)]),
  )
}

function rewriteEitherReturns(
  fnPath: NodePath<t.FunctionExpression>,
  rightHelper: t.Identifier,
): void {
  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    ReturnStatement(path: NodePath<t.ReturnStatement>) {
      if (
        (path.node as t.ReturnStatement & { __yeetGenerated?: boolean })
          .__yeetGenerated
      ) {
        return
      }

      const argument = path.node.argument
      if (argument === null || argument === undefined) {
        path.node.argument = t.callExpression(t.cloneNode(rightHelper), [
          t.unaryExpression('void', t.numericLiteral(0)),
        ])
        return
      }

      if (isDefinitelyNotLeft(argument)) {
        path.node.argument = t.callExpression(t.cloneNode(rightHelper), [
          argument,
        ])
        return
      }

      const ret = path.scope.generateUidIdentifier('yeetReturn')
      const value =
        fnPath.node.async && !t.isAwaitExpression(argument)
          ? t.awaitExpression(argument)
          : argument
      path.replaceWithMultiple([
        constDeclaration(ret, value),
        generatedReturn(finishEitherReturn(t.cloneNode(ret), rightHelper)),
      ])
    },
  })
}

function isDefinitelyNotLeft(node: t.Expression): boolean {
  const expression = skipTransparentExpressionNode(node)
  if (
    t.isNullLiteral(expression) ||
    t.isStringLiteral(expression) ||
    t.isNumericLiteral(expression) ||
    t.isBooleanLiteral(expression) ||
    t.isBigIntLiteral(expression) ||
    t.isTemplateLiteral(expression) ||
    t.isUnaryExpression(expression) ||
    t.isBinaryExpression(expression) ||
    t.isUpdateExpression(expression) ||
    t.isFunctionExpression(expression) ||
    t.isArrowFunctionExpression(expression) ||
    t.isClassExpression(expression)
  ) {
    return true
  }

  if (t.isConditionalExpression(expression)) {
    return (
      isDefinitelyNotLeft(expression.consequent) &&
      isDefinitelyNotLeft(expression.alternate)
    )
  }

  if (t.isSequenceExpression(expression)) {
    const last = expression.expressions.at(-1)
    return last !== undefined && isDefinitelyNotLeft(last)
  }

  return false
}

function rewriteFinalizingReturns(
  fnPath: NodePath<t.FunctionExpression>,
  finish: (ret: t.Expression) => t.Expression,
): void {
  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    ReturnStatement(path: NodePath<t.ReturnStatement>) {
      if (
        (path.node as t.ReturnStatement & { __yeetGenerated?: boolean })
          .__yeetGenerated
      ) {
        return
      }

      const argument = path.node.argument
      if (argument === null || argument === undefined) {
        path.node.argument = finish(
          t.unaryExpression('void', t.numericLiteral(0)),
        )
        return
      }

      const ret = path.scope.generateUidIdentifier('yeetReturn')
      path.replaceWithMultiple([
        constDeclaration(ret, argument),
        generatedReturn(finish(t.cloneNode(ret))),
      ])
    },
  })
}

function rewriteCollectReturns(
  fnPath: NodePath<t.FunctionExpression>,
  errors: t.Identifier,
  values: t.Identifier,
): void {
  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    ReturnStatement(path: NodePath<t.ReturnStatement>) {
      const argument = path.node.argument
      if (argument === null || argument === undefined) {
        path.node.argument = collectedObject(errors, values)
        return
      }

      path.node.argument = t.sequenceExpression([
        argument,
        collectedObject(errors, values),
      ])
    },
  })
}

function collectedObject(
  errors: t.Identifier,
  values: t.Identifier,
): t.ObjectExpression {
  return t.objectExpression([
    t.objectProperty(t.identifier('errors'), t.cloneNode(errors)),
    t.objectProperty(t.identifier('values'), t.cloneNode(values)),
  ])
}

function appendFallthroughReturn(
  fnPath: NodePath<t.FunctionExpression>,
  rightHelper: t.Identifier,
): void {
  const last = fnPath.node.body.body.at(-1)
  if (t.isReturnStatement(last) || t.isThrowStatement(last)) return

  fnPath.node.body.body.push(
    t.returnStatement(
      t.callExpression(t.cloneNode(rightHelper), [
        t.unaryExpression('void', t.numericLiteral(0)),
      ]),
    ),
  )
}

function finishEitherReturn(
  ret: t.Identifier,
  rightHelper: t.Identifier,
): t.ConditionalExpression {
  return t.conditionalExpression(
    t.logicalExpression(
      '&&',
      t.logicalExpression(
        '&&',
        t.binaryExpression('!==', t.cloneNode(ret), t.nullLiteral()),
        t.binaryExpression(
          '===',
          t.unaryExpression('typeof', t.cloneNode(ret)),
          t.stringLiteral('object'),
        ),
      ),
      isTag(ret, 'Left'),
    ),
    t.cloneNode(ret),
    t.callExpression(t.cloneNode(rightHelper), [t.cloneNode(ret)]),
  )
}
