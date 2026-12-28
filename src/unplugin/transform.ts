import generate from '@babel/generator'
import { parse } from '@babel/parser'
import traverse, { type NodePath } from '@babel/traverse'
import * as t from '@babel/types'

import { lowerRecovery } from './recovery.ts'

const reasons = {
  generator: 'Pass one inline anonymous generator.',
  scheduling: 'Async lowering can change observable microtask order.',
  async: 'Only either can lower an async generator.',
  parameters:
    'Use a parameterless generator or a single check identifier for validate.',
  frame:
    'The generator observes this, arguments, eval, new.target or a captured or reassigned parameter.',
  finally: 'Control flow in finally can override a short circuit.',
  delegation: 'Delegate with yield* in either.',
  operand:
    'Cannot prove that the delegated value is an outcome or supported step.',
  position:
    'This yield position requires the runtime. Check evaluation order before moving it to a separate initializer.',
  check: 'Use check only as a direct yield* check(outcome) step.',
  cleanup: 'A check or fallback candidate may carry release failures.',
  close: 'Keep iterator shutdown separate from pulling the next item.',
  statement: 'Use a standalone yield outcome statement inside a block.',
  handlers:
    'Use an inline object with distinct, non-reserved literal keys and arrow handlers.',
} as const

type Reason = keyof typeof reasons

/** A recognized Yeet call that will use its runtime implementation. */
export type YeetBailout = {
  readonly id: string
  /** One-based source coordinates of the original call. */
  readonly line: number
  readonly column: number
  readonly combinator: CombinatorName
  readonly reason: Reason
  readonly message: string
}

export type YeetTransformOptions = {
  /** Opt into experimental async lowering. May change microtask ordering. */
  experimentalAsync?: boolean
  /**
   * Inspect an unsupported call that stays on the runtime path. Reports can
   * arrive even when no calls in a file are optimized.
   *
   * @param diagnostic - Source location and reason for skipping the call.
   *
   * @example
   * ```ts
   * import yeet from "@big-time/yeet/unplugin/vite"
   * const plugins = [yeet({ onBailout: diagnostic => console.warn(diagnostic) })]
   * ```
   */
  onBailout?: (diagnostic: YeetBailout) => void
  moduleNames?: readonly string[]
  streamModuleNames?: readonly string[]
  schemaModuleNames?: readonly string[]
}

export type YeetTransformResult = {
  code: string
  map: unknown
  optimized: number
  bailed: number
}

type CombinatorName = 'recover' | 'either' | 'validate' | 'firstOf' | 'collect'
type EitherIntrinsicName = 'attempt' | 'ensure' | 'left' | 'right'
type HelperKey = 'capture' | 'either' | 'isEither' | 'left' | 'right'
type StreamItemHelperName = 'chunks' | 'lines' | 'ndjson' | 'sse'

type HelperIds = {
  readonly ids: Map<HelperKey, t.Identifier>
  readonly declaration: t.ImportDeclaration
}

type TransformState = {
  readonly lowered: WeakSet<t.Node>
  readonly steps: WeakMap<t.Node, boolean>
  readonly experimentalAsync: boolean
  readonly moduleNames: readonly string[]
  readonly schemaModuleNames: readonly string[]
  readonly streamModuleNames: readonly string[]
  readonly helpers: Map<string, HelperIds>
  asyncStep?: t.Identifier
  unwind?: t.Identifier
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

type EitherIntrinsicCall = {
  readonly name: EitherIntrinsicName
  readonly call: NodePath<t.CallExpression>
  readonly arguments: readonly t.Expression[]
}

const FLOW_MODULE = '@big-time/yeet/flow'
const DEFAULT_MODULE_NAMES = ['@big-time/yeet', 'yeet', FLOW_MODULE]
const DEFAULT_STREAM_MODULE_NAMES = ['@big-time/yeet/stream', 'yeet/stream']
const COMBINATOR_NAMES = new Set<CombinatorName>([
  'recover',
  'either',
  'validate',
  'firstOf',
  'collect',
])
const EITHER_INTRINSIC_NAMES = new Set<EitherIntrinsicName>([
  'attempt',
  'ensure',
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
  capture: 'capture',
  either: 'either',
  isEither: 'isEither',
  left: 'left',
  right: 'right',
} satisfies Record<HelperKey, string>
const DRAINS = new Set(['bytes', 'text', 'json', 'consume', 'collectText'])
const MAYBE_COMBINATOR =
  /\b(?:all|either|validate|firstOf|collect|recover|parse|scoped|deadline|retry|bytes|text|json|consume|collectText)\b/

export function transformYeet(
  code: string,
  id: string,
  options: YeetTransformOptions = {},
): YeetTransformResult | null {
  if (!code.includes('import') || !MAYBE_COMBINATOR.test(code)) return null

  const ast = parse(code, {
    sourceType: 'module',
    sourceFilename: id,
    plugins: /\.[cm]?ts$/i.test(id) ? ['typescript'] : ['typescript', 'jsx'],
  })

  const state: TransformState = {
    lowered: new WeakSet(),
    steps: new WeakMap(),
    experimentalAsync: options.experimentalAsync === true,
    moduleNames: options.moduleNames ?? DEFAULT_MODULE_NAMES,
    schemaModuleNames: options.schemaModuleNames ?? [
      '@big-time/yeet/schema',
      'yeet/schema',
    ],
    streamModuleNames: options.streamModuleNames ?? DEFAULT_STREAM_MODULE_NAMES,
    helpers: new Map(),
    optimized: 0,
    bailed: 0,
  }

  traverse(ast, {
    CallExpression(path) {
      const target = importedCall(path)
      if (!target) return
      const { name, source } = target
      const root = state.moduleNames.includes(source)
      if (root && name === 'all') {
        if (lowerRightTuple(path, source)) state.optimized++
        return
      }
      if (!root || !isCombinatorName(name)) {
        const observed =
          (name === 'parse' && state.schemaModuleNames.includes(source)) ||
          (root &&
            (name === 'scoped' || name === 'retry' || name === 'deadline')) ||
          (state.streamModuleNames.includes(source) && DRAINS.has(name))
        if (observed && observeImmediately(path)) state.optimized++
        return
      }
      // A sequence needs no generator rewrite or bailout diagnostic.
      if (
        (name === 'collect' || name === 'firstOf') &&
        !t.isFunctionExpression(path.node.arguments[0])
      )
        return
      const reason = lowerCombinatorCall(path, { name, source }, state)
      // Keep the generator and its runtime scheduling on a bailout. Its
      // immediately awaited return value can still skip iterator support.
      if (reason && name === 'either' && observeImmediately(path))
        state.optimized++
      if (reason === undefined) {
        if (name !== 'collect') state.lowered.add(path.node)
        state.optimized++
        return
      }
      state.bailed++
      const start = path.node.loc?.start
      if (start && options.onBailout) {
        try {
          options.onBailout({
            id,
            line: start.line,
            column: start.column + 1,
            combinator: name,
            reason,
            message: reasons[reason],
          })
        } catch {
          // A diagnostic sink must not change the generated program.
        }
      }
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

// Only an immediate await proves the promise cannot escape. A saved,
// returned or chained call must retain its ordinary public contract.
function observeImmediately(path: NodePath<t.CallExpression>): boolean {
  const callee = path.node.callee
  if (
    !t.isIdentifier(callee) ||
    !skipTransparentParents(path).parentPath.isAwaitExpression()
  )
    return false
  path.node.callee = t.logicalExpression(
    '??',
    member(callee, '_observe'),
    t.cloneNode(callee),
  )
  return true
}

function importedCall(
  path: NodePath<t.CallExpression>,
): { readonly name: string; readonly source: string } | undefined {
  if (!path.get('callee').isIdentifier()) return undefined
  const callee = path.get('callee') as NodePath<t.Identifier>
  const binding = path.scope.getBinding(callee.node.name)
  const bindingPath = binding?.path
  if (
    !bindingPath?.isImportSpecifier() ||
    bindingPath.node.importKind === 'type'
  )
    return undefined

  const imported = bindingPath.node.imported
  const name = t.isIdentifier(imported) ? imported.name : imported.value

  const declaration = bindingPath.parentPath
  if (
    !declaration.isImportDeclaration() ||
    declaration.node.importKind === 'type'
  )
    return undefined

  const source = declaration.node.source.value
  return { name, source }
}

function isCombinatorName(name: string): name is CombinatorName {
  return COMBINATOR_NAMES.has(name as CombinatorName)
}

function getEitherIntrinsicCall(
  path: NodePath<t.YieldExpression>,
  source: string,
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
  // Only an explicit await guarantees a settled recovery or scope result.
  if (
    awaited &&
    (name === 'recover' ||
      name === 'deadline' ||
      name === 'retry' ||
      name === 'scoped')
  )
    return 'settled'
  if (awaited) return undefined
  if (
    name === undefined ||
    !EITHER_INTRINSIC_NAMES.has(name as EitherIntrinsicName)
  ) {
    return undefined
  }

  const intrinsic = name as EitherIntrinsicName
  const arity = expression.node.arguments.length
  if (intrinsic === 'attempt') {
    if (!path.getFunctionParent()?.node.async || ![1, 2].includes(arity))
      return undefined
  } else if (intrinsic === 'ensure') {
    if (arity !== 2 && arity !== 3) return undefined
  } else if (arity !== 1) return undefined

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
  if (
    !bindingPath?.isImportSpecifier() ||
    bindingPath.node.importKind === 'type'
  )
    return undefined

  const declaration = bindingPath.parentPath
  if (
    !declaration.isImportDeclaration() ||
    declaration.node.importKind === 'type'
  )
    return undefined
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

// Fresh Rights cannot contribute cleanup, a refusal or a pending task.
// Keep their payloads in the original array evaluation context, including
// await, spreads inside expressions and abrupt exits during construction.
function lowerRightTuple(path: NodePath<t.CallExpression>, source: string) {
  const inputs = path.get('arguments')[0]
  if (path.node.arguments.length !== 1 || !inputs?.isArrayExpression())
    return false
  let right: t.Identifier | undefined
  const values: t.Expression[] = []
  for (const item of inputs.get('elements')) {
    if (!item.isCallExpression() || item.node.arguments.length !== 1)
      return false
    const callee = item.get('callee')
    const value = item.node.arguments[0]
    if (
      !callee.isIdentifier() ||
      getImportedName(callee, source) !== 'right' ||
      !t.isExpression(value)
    )
      return false
    right ??= callee.node
    values.push(value)
  }
  if (!right) return false
  path.replaceWith(t.callExpression(right, [t.arrayExpression(values)]))
  return true
}

function lowerCombinatorCall(
  callPath: NodePath<t.CallExpression>,
  target: { readonly name: CombinatorName; readonly source: string },
  state: TransformState,
): Reason | undefined {
  const program = callPath.scope.getProgramParent().path
  if (!program.isProgram()) return 'generator'
  const { name, source } = target
  if (name === 'recover') {
    const lowered = lowerRecovery(
      callPath,
      (callee) => getImportedName(callee, source),
      (key) => getHelper(ensureHelpers(program, source, state, [key]), key),
    )
    if (!lowered) return 'handlers'
    // The visitor counts recover. A fused either no longer has a call to visit.
    state.optimized += lowered - 1
    return undefined
  }
  const args = callPath.get('arguments')
  const fn = args[0]
  if (
    args.length !== 1 ||
    !fn?.isFunctionExpression() ||
    !fn.node.generator ||
    fn.node.id !== null
  )
    return 'generator'
  if (fn.node.async && name !== 'either') return 'async'
  if (fn.node.async && !state.experimentalAsync) return 'scheduling'
  const params = fn.get('params')
  const check = params[0]
  if (
    params.length > (name === 'validate' ? 1 : 0) ||
    (check && !check.isIdentifier())
  )
    return 'parameters'
  const frame = generatorFrameReason(fn)
  if (frame) return frame

  switch (name) {
    case 'either': {
      const { reason, primary } = analyzeSteps(fn, state)
      if (reason) return reason
      lowerEitherCall(callPath, fn, program, source, state, primary)
      break
    }
    case 'validate': {
      const checkName = check?.isIdentifier() ? check.node.name : undefined
      const reason = analyzeValidation(fn, checkName, source)
      if (reason) return reason
      lowerValidateCall(callPath, fn, program, source, state, checkName)
      break
    }
    case 'firstOf':
    case 'collect': {
      const reason = analyzeCandidates(
        fn,
        name === 'firstOf' ? source : undefined,
      )
      if (reason) return reason
      if (name === 'firstOf')
        lowerFirstOfCall(callPath, fn, program, source, state)
      else
        lowerCollectCall(
          callPath,
          fn,
          getHelper(ensureHelpers(program, source, state, ['left']), 'left'),
        )
    }
  }
  return undefined
}

// These callbacks are rewritten as parameterless arrows. Keep the generator
// when user code observes its frame or can override a short-circuit in finally.
function generatorFrameReason(
  fn: NodePath<t.FunctionExpression>,
): Reason | undefined {
  for (const binding of Object.values(fn.scope.bindings)) {
    if (binding.kind !== 'param') continue
    if (
      !binding.constant ||
      binding.referencePaths.some((ref) => ref.getFunctionParent() !== fn)
    )
      return 'frame'
  }

  let needed: Reason | undefined
  fn.traverse({
    Function(path) {
      if (!path.isArrowFunctionExpression()) path.skip()
    },
    MetaProperty(path) {
      if (path.node.meta.name === 'new') {
        needed = 'frame'
        path.stop()
      }
    },
    ThisExpression(path) {
      needed = 'frame'
      path.stop()
    },
    ReferencedIdentifier(path) {
      if (path.node.name === 'arguments' || path.node.name === 'eval') {
        needed = 'frame'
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
          needed = 'finally'
          inner.stop()
        },
      })
      if (needed) path.stop()
    },
  })
  return needed
}

function aggregate(
  tag: 'AllFailed' | 'ChecksFailed',
  errors: t.Expression,
): t.ObjectExpression {
  return t.objectExpression([
    t.objectProperty(t.identifier('_tag'), t.stringLiteral(tag)),
    t.objectProperty(t.identifier('errors'), errors),
  ])
}

// Keep the boundary outside user try/finally blocks so local catches
// run first. Accumulators must remain visible when the body fails.
function captureDefects(
  path: NodePath<t.FunctionExpression>,
  left: t.Identifier,
  {
    errors,
    values,
    tag,
    primary,
  }: {
    errors?: t.Identifier
    values?: t.Identifier
    tag?: 'AllFailed' | 'ChecksFailed'
    primary?: t.Identifier | undefined
  },
): void {
  const cause = path.scope.generateUidIdentifier('cause')
  const defect = t.objectExpression([
    t.objectProperty(t.identifier('_tag'), t.stringLiteral('Rejected')),
    t.objectProperty(t.identifier('cause'), t.cloneNode(cause)),
  ])
  // The driver has already seen a delegated Left before native cleanup.
  // Preserve the very same defect shape if the generated return throws.
  const failure = primary
    ? t.conditionalExpression(
        t.cloneNode(primary),
        t.objectExpression([
          t.objectProperty(t.identifier('_tag'), t.stringLiteral('Rejected')),
          t.objectProperty(
            t.identifier('cause'),
            t.objectExpression([
              t.objectProperty(
                t.identifier('_tag'),
                t.stringLiteral('Suppressed'),
              ),
              t.objectProperty(t.identifier('error'), member(primary, 'error')),
              t.objectProperty(
                t.identifier('suppressed'),
                t.arrayExpression([
                  t.objectExpression([
                    t.objectProperty(
                      t.identifier('cause'),
                      t.cloneNode(defect),
                    ),
                  ]),
                ]),
              ),
            ]),
          ),
        ]),
        defect,
      )
    : defect
  const body = path.node.body.body
  const statements = body.splice(0)
  if (primary)
    body.push(
      t.variableDeclaration('let', [
        t.variableDeclarator(t.cloneNode(primary)),
      ]),
    )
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
          values ? t.callExpression(t.cloneNode(left), [defect]) : defect,
        ]),
      ),
    )
  }
  recovery.push(
    t.returnStatement(
      values && errors
        ? collectedObject(errors, values)
        : t.callExpression(t.cloneNode(left), [
            errors && tag ? aggregate(tag, t.cloneNode(errors)) : failure,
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
  fnPath: NodePath<t.FunctionExpression>,
  programPath: NodePath<t.Program>,
  source: string,
  state: TransformState,
  primary?: t.Identifier,
): void {
  const helper = (key: HelperKey) =>
    getHelper(ensureHelpers(programPath, source, state, [key]), key)
  const rightHelper = helper('right')
  if (fnPath.node.async) {
    const asyncHelper = (kind: 'asyncStep' | 'unwind') => {
      const existing = state[kind]
      if (existing) return t.cloneNode(existing)
      const id = programPath.scope.generateUidIdentifier(kind)
      // Async-from-sync iterators resolve the payload before the consumer
      // awaits the step. Box it to avoid assimilating a thenable twice.
      // On Left, the driver observes the yield and then calls return().
      // A synchronous delegate also closes its own iterator. An Attempt
      // already awaited next() and its cursor has no return method.
      const source =
        kind === 'asyncStep'
          ? `async function ${id.name}(value) { return {value: await value} }`
          : `async function ${id.name}(failure, attempt) {
            if (attempt) {
              await failure
              await void 0
              return failure
            }
            for await (const value of failure) {
              await value
              return failure
            }
          }`
      programPath.unshiftContainer('body', parse(source).program.body)
      state[kind] = id
      return t.cloneNode(id)
    }
    rewriteYieldExpressions(fnPath, source, helper, primary, asyncHelper)
    lowerAsyncBody(fnPath, helper)
  } else {
    rewriteYieldExpressions(fnPath, source, helper, primary)
    rewriteEitherReturns(fnPath, rightHelper, () => helper('isEither'))
    appendFallthroughReturn(fnPath, rightHelper)
  }
  captureDefects(fnPath, helper('left'), { primary })

  const body = fnPath.node.body
  const iife = t.callExpression(
    t.arrowFunctionExpression([], body, fnPath.node.async),
    [],
  )
  callPath.replaceWith(
    fnPath.node.async &&
      !skipTransparentParents(callPath).parentPath.isAwaitExpression()
      ? t.callExpression(member(helper('either'), '_async'), [iife])
      : iife,
  )
}

// The driver awaits next() after the generator has run its finalizers.
// Await each explicit return inside the body (including return await p),
// but classify its value only after that outer suspension.
function lowerAsyncBody(
  fn: NodePath<t.FunctionExpression>,
  helper: (key: HelperKey) => t.Identifier,
) {
  fn.traverse({
    Function(path) {
      path.skip()
    },
    ReturnStatement(path) {
      const arg = path.node.argument
      if (!arg) return
      const generated = (
        path.node as t.ReturnStatement & { __yeetGenerated?: boolean }
      ).__yeetGenerated
      path.node.argument = t.objectExpression([
        t.objectProperty(
          t.identifier('value'),
          generated ? arg : t.awaitExpression(arg),
        ),
      ])
    },
  })
  const step = fn.scope.generateUidIdentifier('completion')
  const value = fn.scope.generateUidIdentifier('value')
  const body = t.arrowFunctionExpression([], fn.node.body, true)
  fn.node.body = t.blockStatement([
    constDeclaration(step, t.awaitExpression(t.callExpression(body, []))),
    constDeclaration(
      value,
      t.optionalMemberExpression(
        t.cloneNode(step),
        t.identifier('value'),
        false,
        true,
      ),
    ),
    t.returnStatement(
      t.conditionalExpression(
        t.callExpression(t.cloneNode(helper('isEither')), [t.cloneNode(value)]),
        t.cloneNode(value),
        t.callExpression(t.cloneNode(helper('right')), [t.cloneNode(value)]),
      ),
    ),
  ])
}

type AsyncHelper = (kind: 'asyncStep' | 'unwind') => t.Identifier

function lowerValidateCall(
  callPath: NodePath<t.CallExpression>,
  fnPath: NodePath<t.FunctionExpression>,
  programPath: NodePath<t.Program>,
  source: string,
  state: TransformState,
  checkName: string | undefined,
): void {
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

  captureDefects(fnPath, leftHelper, { errors, tag: 'ChecksFailed' })
  fnPath.node.body.body.unshift(
    t.variableDeclaration('let', [t.variableDeclarator(t.cloneNode(errors))]),
  )
  callPath.replaceWith(
    t.callExpression(t.arrowFunctionExpression([], fnPath.node.body), []),
  )
}

function lowerFirstOfCall(
  callPath: NodePath<t.CallExpression>,
  fnPath: NodePath<t.FunctionExpression>,
  programPath: NodePath<t.Program>,
  source: string,
  state: TransformState,
): void {
  const helpers = ensureHelpers(programPath, source, state, ['left', 'right'])
  const leftHelper = getHelper(helpers, 'left')
  const rightHelper = getHelper(helpers, 'right')
  const errors = fnPath.scope.generateUidIdentifier('yeetErrors')

  rewriteFirstOfYields(fnPath, errors, rightHelper)
  // Evaluate an explicit return expression for its effects, but only
  // a yielded Right can win. Exhaustion also covers zero candidates.
  const exhausted = () =>
    t.callExpression(t.cloneNode(leftHelper), [
      aggregate(
        'AllFailed',
        t.logicalExpression('??', t.cloneNode(errors), t.arrayExpression([])),
      ),
    ])
  rewriteFinalizingReturns(fnPath, exhausted)
  fnPath.node.body.body.push(t.returnStatement(exhausted()))

  captureDefects(fnPath, leftHelper, { errors, tag: 'AllFailed' })
  fnPath.node.body.body.unshift(
    t.variableDeclaration('let', [t.variableDeclarator(t.cloneNode(errors))]),
  )
  callPath.replaceWith(
    t.callExpression(t.arrowFunctionExpression([], fnPath.node.body), []),
  )
}

function lowerCollectCall(
  callPath: NodePath<t.CallExpression>,
  fnPath: NodePath<t.FunctionExpression>,
  left: t.Identifier,
): void {
  const failures = fnPath.scope.generateUidIdentifier('yeetFailures')
  const values = fnPath.scope.generateUidIdentifier('yeetValues')

  rewriteCollectYields(fnPath, failures, values)
  rewriteCollectReturns(fnPath, failures, values)
  fnPath.node.body.body.push(
    t.returnStatement(collectedObject(failures, values)),
  )
  captureDefects(fnPath, left, { errors: failures, values })

  fnPath.node.body.body.unshift(
    t.variableDeclaration('const', [
      t.variableDeclarator(t.cloneNode(failures), t.arrayExpression([])),
    ]),
    t.variableDeclaration('const', [
      t.variableDeclarator(t.cloneNode(values), t.arrayExpression([])),
    ]),
  )
  callPath.replaceWith(
    t.callExpression(t.arrowFunctionExpression([], fnPath.node.body), []),
  )
}

function analyzeSteps(
  fnPath: NodePath<t.FunctionExpression>,
  state: TransformState,
) {
  let reason: Reason | undefined
  let primary: t.Identifier | undefined
  function cleanup(path: NodePath) {
    // A catch surrounding cleanup can resume after the runner has already
    // seen a refusal. Only the iterator driver can distinguish those exits.
    if (
      path.findParent(
        (p) => p === fnPath || (p.isTryStatement() && !!p.node.handler),
      ) !== fnPath
    ) {
      reason = 'finally'
      path.stop()
    }
    primary ??= fnPath.scope.generateUidIdentifier('primary')
  }
  fnPath.traverse({
    Function(path) {
      path.skip()
    },
    TryStatement(path) {
      if (path.node.finalizer) cleanup(path)
    },
    ForOfStatement: cleanup,
    VariableDeclaration(path) {
      if (path.node.kind === 'using' || path.node.kind === 'await using')
        cleanup(path)
    },
    YieldExpression(path) {
      reason = yieldReason(path, state)
      if (reason) path.stop()
    },
  })
  return { reason, primary }
}

function analyzeValidation(
  fnPath: NodePath<t.FunctionExpression>,
  checkName: string | undefined,
  source: string,
): Reason | undefined {
  const checkBinding =
    checkName === undefined ? undefined : fnPath.scope.getBinding(checkName)
  let reason: Reason | undefined

  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    Identifier(path: NodePath<t.Identifier>) {
      if (
        checkName !== undefined &&
        path.node.name === checkName &&
        path.scope.getBinding(checkName)?.path === path &&
        path !== checkBinding?.path
      ) {
        reason = 'check'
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
        reason = 'check'
        path.stop()
      }
    },
    YieldExpression(path: NodePath<t.YieldExpression>) {
      const input = validationInput(path, checkBinding)
      if (!input) reason = 'check'
      else if (!plainCheck(input, source)) reason = 'cleanup'
      if (reason) path.stop()
    },
  })

  return reason
}

// A local validator with a single return can prove the same thing as an
// inline constructor. Stop at one call so recursive helpers stay on the runtime.
function plainCheck(input: NodePath<t.Expression>, source: string): boolean {
  if (plainCandidate(input, source)) return true
  const call = skipTransparentExpressionPath(input)
  if (!call.isCallExpression()) return false
  const callee = call.get('callee')
  if (!callee.isIdentifier()) return false
  const binding = callee.scope.getBinding(callee.node.name)
  if (!binding?.constant || !binding.path.isFunctionDeclaration()) return false
  const fn = binding.path
  if (fn.node.async || fn.node.generator) return false
  const body = fn.get('body').get('body')
  if (body.length !== 1 || !body[0]?.isReturnStatement()) return false
  const value = body[0].get('argument')
  return value.isExpression() && plainCandidate(value, source)
}

// Lowered searches and validations only collect ordinary payloads. Leave
// candidates that might report CleanupFailed or Suppressed to the runtime.
function plainCandidate(path: NodePath<t.Expression>, source: string): boolean {
  const expression = skipTransparentExpressionPath(path)
  if (expression.isConditionalExpression())
    return (
      plainCandidate(expression.get('consequent'), source) &&
      plainCandidate(expression.get('alternate'), source)
    )
  if (!expression.isCallExpression()) return false
  const callee = expression.get('callee')
  if (!callee.isIdentifier()) return false
  const name = getImportedName(callee, source)
  if (name === 'right') return true
  const payload = expression.node.arguments[0]
  return (
    name === 'left' &&
    t.isExpression(payload) &&
    isDefinitelyPlainValue(payload)
  )
}

function analyzeCandidates(
  fnPath: NodePath<t.FunctionExpression>,
  searchSource?: string,
): Reason | undefined {
  let reason: Reason | undefined
  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    // A native return can run a disposer, a finally block or a nested
    // IteratorClose. The lowered catch cannot tell it from a producer throw.
    VariableDeclaration(path) {
      if (path.node.kind === 'using') {
        reason = 'close'
        path.stop()
      }
    },
    YieldExpression(path: NodePath<t.YieldExpression>) {
      const argument = path.get('argument')
      if (
        path.node.delegate ||
        !argument.isExpression() ||
        !isDirectYieldExpressionStatement(path)
      )
        reason = 'statement'
      else if (
        path.findParent(
          (parent) =>
            parent === fnPath ||
            parent.isTryStatement() ||
            parent.isForOfStatement(),
        ) !== fnPath
      )
        reason = 'close'
      else if (searchSource && !plainCandidate(argument, searchSource))
        reason = 'cleanup'
      if (reason) path.stop()
    },
  })
  return reason
}

function validationInput(
  path: NodePath<t.YieldExpression>,
  checkBinding: ReturnType<
    NodePath<t.FunctionExpression>['scope']['getBinding']
  >,
): NodePath<t.Expression> | undefined {
  const call = path.get('argument')
  if (!checkBinding || !path.node.delegate || !call.isCallExpression()) return
  const callee = call.get('callee')
  if (
    !callee.isIdentifier() ||
    callee.scope.getBinding(callee.node.name) !== checkBinding
  )
    return
  const args = call.get('arguments')
  if (args.length !== 1 || !args[0]?.isExpression()) return
  if (!isDirectLowerableYieldPosition(path, path.getStatementParent())) return
  return args[0]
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

function yieldReason(
  path: NodePath<t.YieldExpression>,
  state: TransformState,
): Reason | undefined {
  const argument = path.node.argument
  if (!path.node.delegate || argument === null || argument === undefined) {
    return 'delegation'
  }
  if (!isDirectLowerableYieldPosition(path, path.getStatementParent()))
    return 'position'
  const argumentPath = path.get('argument')
  if (
    (!argumentPath.isExpression() ||
      !isPlausibleEitherExpressionPath(argumentPath, state)) &&
    !isProvenStreamItemYield(path, argument, state.streamModuleNames)
  ) {
    return 'operand'
  }

  return undefined
}

// An extracted helper may return an iterator. Its return slot is invisible
// to code that only inspects _tag and value. Require evidence at each call.
function producesStep(path: NodePath, state: TransformState): boolean {
  const callee = path.isExpression()
    ? skipTransparentExpressionPath(path)
    : path
  if (callee.isIdentifier()) {
    const binding = callee.scope.getBinding(callee.node.name)
    if (!binding || (!binding.constant && binding.kind !== 'module'))
      return false
    const declaration = binding.path
    if (
      declaration.isImportSpecifier() &&
      declaration.parentPath.isImportDeclaration()
    ) {
      const from = declaration.parentPath.node.source.value
      const imported = declaration.node.imported
      const name = t.isIdentifier(imported) ? imported.name : imported.value
      if (state.schemaModuleNames.includes(from)) return name === 'parse'
      if (state.streamModuleNames.includes(from)) return DRAINS.has(name)
      if (from === '@big-time/yeet/result' || from === 'yeet/result')
        return name === 'left' || name === 'right' || name === 'fromJSON'
      return (
        state.moduleNames.includes(from) &&
        (EITHER_INTRINSIC_NAMES.has(name as EitherIntrinsicName) ||
          [
            'capture',
            'either',
            'all',
            'validate',
            'firstOf',
            'recover',
            'scoped',
            'deadline',
            'retry',
          ].includes(name))
      )
    }
    const init = declaration.isFunctionDeclaration()
      ? declaration
      : getConstBindingInitializer(declaration)
    const cached = state.steps.get(binding.path.node)
    if (cached !== undefined) return cached
    state.steps.set(binding.path.node, false)
    const safe = !!init && producesStep(init, state)
    state.steps.set(binding.path.node, safe)
    return safe
  }
  if (!callee.isFunction() || callee.node.generator) return false
  const body = callee.get('body')
  if (body.isExpression()) return isPlausibleEitherExpressionPath(body, state)
  let safe = true
  body.traverse({
    Function(inner) {
      inner.skip()
    },
    ReturnStatement(ret) {
      const value = ret.get('argument')
      if (
        !value.isExpression() ||
        !isPlausibleEitherExpressionPath(value, state)
      ) {
        safe = false
        ret.stop()
      }
    },
  })
  return safe
}

function isPlausibleEitherExpressionPath(
  path: NodePath<t.Expression>,
  state: TransformState,
): boolean {
  const expression = skipTransparentExpressionPath(path)
  if (state.lowered.has(expression.node)) return true
  if (expression.isCallExpression())
    return producesStep(expression.get('callee'), state)
  if (expression.isAwaitExpression())
    return isPlausibleEitherExpressionPath(expression.get('argument'), state)
  if (expression.isConditionalExpression())
    return (
      isPlausibleEitherExpressionPath(expression.get('consequent'), state) &&
      isPlausibleEitherExpressionPath(expression.get('alternate'), state)
    )
  if (!expression.isIdentifier()) return false
  const binding = expression.scope.getBinding(expression.node.name)
  if (!binding || (!binding.constant && binding.kind !== 'module')) return false
  const initializer = getConstBindingInitializer(binding.path)
  const cached = state.steps.get(binding.identifier)
  if (cached !== undefined) return cached
  state.steps.set(binding.identifier, false)
  const safe =
    !!initializer && isPlausibleEitherExpressionPath(initializer, state)
  state.steps.set(binding.identifier, safe)
  return safe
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

function isTransparentExpression(node: t.Node) {
  return (
    t.isTSAsExpression(node) ||
    t.isTSSatisfiesExpression(node) ||
    t.isTSNonNullExpression(node) ||
    t.isTSTypeAssertion(node) ||
    t.isTSInstantiationExpression(node) ||
    t.isParenthesizedExpression(node)
  )
}

function skipTransparentExpressionNode(node: t.Expression): t.Expression {
  while (isTransparentExpression(node)) node = node.expression
  return node
}

function skipTransparentExpressionPath(
  path: NodePath<t.Expression>,
): NodePath<t.Expression> {
  let current: NodePath<any> = path
  while (isTransparentExpression(current.node)) {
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
  while (isTransparentExpression(current.parentPath.node)) {
    current = current.parentPath
  }
  return current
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

function rewriteYieldExpressions(
  fnPath: NodePath<t.FunctionExpression>,
  source: string,
  helper: (key: HelperKey) => t.Identifier,
  primary?: t.Identifier,
  asyncHelper?: AsyncHelper,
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
          helper,
          primary,
          asyncHelper,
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
  condition: t.Expression | undefined,
  stop: (value: t.Expression) => t.ReturnStatement,
): t.TryStatement {
  const cause = path.scope.generateUidIdentifier('defect')
  const fail = (value: t.Expression) =>
    stop(t.callExpression(t.cloneNode(left), [value]))
  return t.tryStatement(
    t.blockStatement([
      condition ? t.ifStatement(condition, fail(expression)) : fail(expression),
    ]),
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

function buildEitherYieldRewrite(
  path: NodePath<t.YieldExpression>,
  statement: NodePath<t.Statement>,
  source: string,
  helper: (key: HelperKey) => t.Identifier,
  primary?: t.Identifier,
  asyncHelper?: AsyncHelper,
): YieldRewrite {
  const receive = (value: t.Expression) =>
    asyncHelper
      ? t.memberExpression(
          t.awaitExpression(
            t.callExpression(asyncHelper('asyncStep'), [value]),
          ),
          t.identifier('value'),
        )
      : value
  const stop = (
    value: t.Expression,
    attempt: t.Expression = t.booleanLiteral(false),
  ) => {
    const result = asyncHelper
      ? t.awaitExpression(
          t.callExpression(asyncHelper('unwind'), [value, attempt]),
        )
      : value
    return generatedReturn(
      primary
        ? t.assignmentExpression('=', t.cloneNode(primary), result)
        : result,
    )
  }

  const intrinsic = getEitherIntrinsicCall(path, source)
  if (intrinsic === undefined || intrinsic === 'settled') {
    const argument = path.node.argument
    if (argument === null || argument === undefined) {
      throw new Error('Missing lowerable yield argument')
    }

    const temp = path.scope.generateUidIdentifier('yeet')
    if (asyncHelper && intrinsic !== 'settled') {
      // A wrapper can hide an Attempt. Await its cursor step directly so
      // resumption does not cross an extra promise or allocate a Right.
      const input = path.scope.generateUidIdentifier('input')
      const tag = path.scope.generateUidIdentifier('tag')
      const attempt = path.scope.generateUidIdentifier('attempt')
      const choose = (yes: t.Expression, no: t.Expression) =>
        t.conditionalExpression(t.cloneNode(attempt), yes, no)
      return {
        path,
        statement,
        prelude: [
          constDeclaration(input, argument),
          constDeclaration(tag, member(input, '_tag')),
          constDeclaration(
            attempt,
            t.binaryExpression(
              '===',
              t.cloneNode(tag),
              t.stringLiteral('Attempt'),
            ),
          ),
          constDeclaration(
            temp,
            choose(
              t.awaitExpression(t.callExpression(member(input, 'step'), [])),
              // A delegated outcome can be a native promise. Resolve it before
              // applying the same payload and unwind steps as yield* await.
              t.conditionalExpression(
                t.binaryExpression(
                  '===',
                  t.cloneNode(tag),
                  t.unaryExpression('void', t.numericLiteral(0)),
                ),
                t.awaitExpression(t.cloneNode(input)),
                t.cloneNode(input),
              ),
            ),
          ),
          t.ifStatement(
            choose(
              t.unaryExpression('!', member(temp, 'done')),
              isTag(temp, 'Left'),
            ),
            stop(
              choose(member(temp, 'value'), t.cloneNode(temp)),
              t.cloneNode(attempt),
            ),
          ),
        ],
        // Attempt.step already awaited its payload. A Right still needs it.
        replacement: choose(
          member(temp, 'value'),
          receive(member(temp, 'value')),
        ),
      }
    }
    const payload = member(temp, 'value')
    return {
      path,
      statement,
      replacement: receive(payload),
      prelude: [
        constDeclaration(temp, argument),
        t.ifStatement(isTag(temp, 'Left'), stop(t.cloneNode(temp))),
      ],
    }
  }

  const first = intrinsic.arguments[0]
  if (first === undefined) throw new Error('Missing yeet intrinsic argument')

  if (intrinsic.name === 'attempt') {
    // Await the same step as AttemptCursor.next(). Inlining the work
    // resumes the body before an already queued cancellation can run.
    const step = path.scope.generateUidIdentifier('step')
    const call = t.cloneNode(intrinsic.call.node, true)
    return {
      path,
      statement,
      replacement: member(step, 'value'),
      removeStatement: isDirectYieldExpressionStatement(path),
      prelude: [
        constDeclaration(
          step,
          t.awaitExpression(
            t.callExpression(
              t.memberExpression(call, t.identifier('step')),
              [],
            ),
          ),
        ),
        t.ifStatement(
          t.unaryExpression('!', member(step, 'done')),
          stop(member(step, 'value'), t.booleanLiteral(true)),
        ),
      ],
    }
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
        stop(t.cloneNode(result)),
      ],
    }
  }

  if (intrinsic.name === 'right') {
    const value = path.scope.generateUidIdentifier('yeetValue')
    return {
      path,
      statement,
      replacement: receive(t.cloneNode(value)),
      prelude: [constDeclaration(value, t.cloneNode(first, true))],
    }
  }

  const second = intrinsic.arguments[1]
  if (second === undefined) {
    throw new Error('Missing yeet guard lowering helper')
  }

  const value = path.scope.generateUidIdentifier('yeetValue')
  const onFail = path.scope.generateUidIdentifier('yeetOnFail')
  const third = intrinsic.arguments[2]
  const conditionOnly = !third
  const bindings = [constDeclaration(value, first)]
  let fail: t.Statement
  if (third) {
    // Evaluate all arguments before invoking the predicate. Both callbacks
    // are inside the failure boundary, but their argument expressions aren't.
    const predicate = path.scope.generateUidIdentifier('predicate')
    bindings.push(
      constDeclaration(predicate, second),
      constDeclaration(onFail, third),
    )
    fail = mappedFailure(
      path,
      helper('left'),
      t.callExpression(t.cloneNode(onFail), [t.cloneNode(value)]),
      t.unaryExpression(
        '!',
        t.callExpression(t.cloneNode(predicate), [t.cloneNode(value)]),
      ),
      stop,
    )
  } else {
    bindings.push(constDeclaration(onFail, second))
    fail = t.ifStatement(
      t.unaryExpression('!', t.cloneNode(value)),
      t.blockStatement([
        mappedFailure(
          path,
          helper('left'),
          t.callExpression(t.cloneNode(onFail), []),
          undefined,
          stop,
        ),
      ]),
    )
  }
  return {
    path,
    statement,
    replacement: receive(
      conditionOnly
        ? t.unaryExpression('void', t.numericLiteral(0))
        : t.cloneNode(value),
    ),
    removeStatement:
      !asyncHelper && conditionOnly && isDirectYieldExpressionStatement(path),
    prelude: [...bindings, fail],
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
  failures: t.Identifier,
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
        t.expressionStatement(callPush(failures, t.cloneNode(rewrite.temp))),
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
    t.callExpression(t.cloneNode(leftHelper), [
      aggregate('ChecksFailed', t.cloneNode(errors)),
    ]),
  )
}

function rewriteEitherReturns(
  fnPath: NodePath<t.FunctionExpression>,
  rightHelper: t.Identifier,
  isEither: () => t.Identifier,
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

      if (isDefinitelyPlainValue(argument)) {
        path.node.argument = t.callExpression(t.cloneNode(rightHelper), [
          argument,
        ])
        return
      }

      const ret = path.scope.generateUidIdentifier('yeetReturn')
      path.replaceWithMultiple([
        constDeclaration(ret, argument),
        generatedReturn(
          t.conditionalExpression(
            t.callExpression(t.cloneNode(isEither()), [t.cloneNode(ret)]),
            t.cloneNode(ret),
            t.callExpression(t.cloneNode(rightHelper), [t.cloneNode(ret)]),
          ),
        ),
      ])
    },
  })
}

function isDefinitelyPlainValue(node: t.Expression): boolean {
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
      isDefinitelyPlainValue(expression.consequent) &&
      isDefinitelyPlainValue(expression.alternate)
    )
  }

  if (t.isSequenceExpression(expression)) {
    const last = expression.expressions.at(-1)
    return last !== undefined && isDefinitelyPlainValue(last)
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
  failures: t.Identifier,
  values: t.Identifier,
): void {
  fnPath.traverse({
    Function(path: NodePath<t.Function>) {
      if (path !== fnPath) path.skip()
    },
    ReturnStatement(path: NodePath<t.ReturnStatement>) {
      const argument = path.node.argument
      if (argument === null || argument === undefined) {
        path.node.argument = collectedObject(failures, values)
        return
      }

      path.node.argument = t.sequenceExpression([
        argument,
        collectedObject(failures, values),
      ])
    },
  })
}

function collectedObject(
  failures: t.Identifier,
  values: t.Identifier,
): t.ObjectExpression {
  return t.objectExpression([
    t.objectProperty(t.identifier('failures'), t.cloneNode(failures)),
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
