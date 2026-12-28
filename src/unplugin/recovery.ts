import type { NodePath } from '@babel/traverse'

import * as t from '@babel/types'

import { inlineProducer } from './producer.ts'
import { constDeclaration, readsFrame, rejectedObject } from './syntax.ts'

const excluded = new Set([
  'Rejected',
  'Suppressed',
  'CleanupFailed',
  'Aborted',
  '__proto__',
])

// Only arrow literals can move to the matching branch without evaluating
// user code later or changing the receiver seen by a handler.
function staticHandlers(object: NodePath<t.ObjectExpression>) {
  const handlers = new Map<string, NodePath<t.ArrowFunctionExpression>>()
  for (const prop of object.get('properties')) {
    if (!prop.isObjectProperty() || prop.node.computed) return
    const handler = prop.get('value')
    if (!handler.isArrowFunctionExpression()) return
    const name = prop.node.key
    const key = t.isIdentifier(name)
      ? name.name
      : t.isStringLiteral(name)
        ? name.value
        : undefined
    if (key === undefined || excluded.has(key) || handlers.has(key)) return
    handlers.set(key, handler)
  }
  return handlers.size ? Array.from(handlers) : undefined
}

// Mirror domainTag's observable checks. A string-only switch excludes
// non-string tags and the static key check excludes infrastructure errors.
function hasTag(error: t.Identifier) {
  const kind = (name: string) =>
    t.binaryExpression(
      '===',
      t.unaryExpression('typeof', t.cloneNode(error)),
      t.stringLiteral(name),
    )
  return t.logicalExpression(
    '&&',
    t.logicalExpression(
      '&&',
      t.logicalExpression('||', kind('object'), kind('function')),
      t.binaryExpression('!==', t.cloneNode(error), t.nullLiteral()),
    ),
    t.binaryExpression('in', t.stringLiteral('_tag'), t.cloneNode(error)),
  )
}

export function lowerRecovery(
  path: NodePath<t.CallExpression>,
  imported: (callee: NodePath<t.Identifier>) => string | undefined,
  helper: (key: 'left' | 'capture' | 'right' | 'isEither') => t.Identifier,
): 0 | 1 | 2 {
  const [input] = path.node.arguments
  const object = path.get('arguments')[1]
  if (
    !t.isIdentifier(path.node.callee) ||
    path.node.arguments.length !== 2 ||
    !t.isExpression(input) ||
    !object?.isObjectExpression()
  )
    return 0
  const handlers = staticHandlers(object)
  if (!handlers) return 0

  // A handler may return a pending outcome even without an async keyword.
  const observe = (value: t.Expression) => {
    const result = t.isIdentifier(value)
      ? value
      : path.scope.generateUidIdentifier('result')
    return t.blockStatement([
      ...(result === value ? [] : [constDeclaration(result, value)]),
      t.returnStatement(
        t.conditionalExpression(
          t.binaryExpression(
            'in',
            t.stringLiteral('then'),
            t.cloneNode(result),
          ),
          t.callExpression(t.cloneNode(helper('capture')), [
            t.cloneNode(result),
          ]),
          t.cloneNode(result),
        ),
      ),
    ])
  }
  const outcome = path.scope.generateUidIdentifier('outcome')
  const error = path.scope.generateUidIdentifier('error')
  const cause = path.scope.generateUidIdentifier('cause')
  const reject = t.catchClause(
    cause,
    t.blockStatement([
      t.returnStatement(
        t.callExpression(t.cloneNode(helper('left')), [rejectedObject(cause)]),
      ),
    ]),
  )
  const [first] = handlers
  if (path.parentPath.isReturnStatement() && handlers.length === 1 && first) {
    const [tag, handler] = first
    const statements = inlineProducer(path, input, tag, error, imported)
    if (statements) {
      // Visit the replacement block only, never the detached handler.
      path.skip()
      const guarded = guardedHandler(handler, error, imported, helper, observe)
      // No Left escapes the producer. Only a nullish handler result needs
      // the original wrapper, and only the handler runs inside the catch.
      path.parentPath.replaceWith(
        t.blockStatement([
          ...statements,
          t.tryStatement(
            guarded ??
              t.blockStatement([
                observe(
                  t.logicalExpression(
                    '??',
                    t.callExpression(handler.node, [t.cloneNode(error)]),
                    t.callExpression(t.cloneNode(helper('left')), [
                      t.cloneNode(error),
                    ]),
                  ),
                ),
              ]),
            reject,
          ),
        ]),
      )
      return guarded ? 2 : 1
    }
  }

  const field = (name: string) =>
    t.memberExpression(t.cloneNode(outcome), t.identifier(name))
  const pass = () => t.returnStatement(t.cloneNode(outcome))
  // The pending path and the switch must share each handler. Cloning the
  // map doubles every nested recovery at each level of the call tree.
  const bindings: t.VariableDeclaration[] = []
  const pending: t.ObjectProperty[] = []
  const cases = handlers.map(([tag, handler]) => {
    const local = path.scope.generateUidIdentifier('handler')
    bindings.push(constDeclaration(local, handler.node))
    pending.push(t.objectProperty(t.stringLiteral(tag), t.cloneNode(local)))
    return t.switchCase(t.stringLiteral(tag), [
      // Dispatch reads the error again for the selected handler.
      observe(
        t.logicalExpression(
          '??',
          t.callExpression(t.cloneNode(local), [field('error')]),
          t.cloneNode(outcome),
        ),
      ),
    ])
  })
  const isPending = path.scope.generateUidIdentifier('pending')
  const dispatch = [
    t.tryStatement(
      t.blockStatement([
        // Test the protocol once. A settled success can leave before we
        // allocate the handlers, and a pending input has no tag to inspect.
        constDeclaration(
          isPending,
          t.binaryExpression(
            'in',
            t.stringLiteral('then'),
            t.cloneNode(outcome),
          ),
        ),
        t.ifStatement(
          t.logicalExpression(
            '&&',
            t.unaryExpression('!', t.cloneNode(isPending)),
            t.binaryExpression('===', field('_tag'), t.stringLiteral('Right')),
          ),
          pass(),
        ),
        ...bindings,
        // Indirect invocation prevents lowering the fallback again.
        t.ifStatement(
          t.cloneNode(isPending),
          t.returnStatement(
            t.callExpression(
              t.sequenceExpression([
                t.numericLiteral(0),
                t.cloneNode(path.node.callee),
              ]),
              [t.cloneNode(outcome), t.objectExpression(pending)],
            ),
          ),
        ),
        constDeclaration(error, field('error')),
        t.ifStatement(
          hasTag(error),
          t.switchStatement(
            t.memberExpression(t.cloneNode(error), t.identifier('_tag')),
            cases,
          ),
        ),
        pass(),
      ]),
      reject,
    ),
  ]

  // Argument evaluation precedes recover. All outcome reads, including
  // the branch tag, belong inside its defect boundary.
  if (path.parentPath.isReturnStatement()) {
    path.skip()
    path.parentPath.replaceWith(
      t.blockStatement([constDeclaration(outcome, input), ...dispatch]),
    )
  } else {
    path.replaceWith(
      t.callExpression(
        t.arrowFunctionExpression([outcome], t.blockStatement(dispatch)),
        [input],
      ),
    )
  }
  return 1
}

// In a straight line of guards there is no user catch or finalizer between
// ensure, either and recover. All three can share the recovery boundary.
function guardedHandler(
  handler: NodePath<t.ArrowFunctionExpression>,
  error: t.Identifier,
  imported: (callee: NodePath<t.Identifier>) => string | undefined,
  helper: (key: 'left' | 'right' | 'isEither') => t.Identifier,
  observe: (value: t.Expression) => t.BlockStatement,
) {
  const [param] = handler.node.params
  if (
    handler.node.async ||
    handler.node.params.length !== 1 ||
    !t.isIdentifier(param)
  )
    return
  const call = handler.get('body')
  if (!call.isCallExpression() || call.node.arguments.length !== 1) return
  const callee = call.get('callee')
  if (!callee.isIdentifier() || imported(callee) !== 'either') return
  const fn = call.get('arguments')[0]
  if (
    !fn?.isFunctionExpression() ||
    fn.node.async ||
    !fn.node.generator ||
    fn.node.id ||
    fn.node.params.length ||
    fn.node.body.directives.length
  )
    return

  const steps = fn.get('body').get('body')
  const last = steps.pop()
  if (!steps.length || !last?.isReturnStatement() || !last.node.argument) return

  // Keep the frame for nested delegations, dynamic scope or a factory
  // that observes the generator's receiver or arguments.
  const movable = (value: t.Expression) => {
    let safe = true
    t.traverseFast(value, (node) => {
      if (t.isYieldExpression(node) || readsFrame(node)) safe = false
    })
    return safe
  }
  if (!movable(last.node.argument)) return
  const guards: t.Statement[] = []
  for (const step of steps) {
    if (!step.isExpressionStatement()) return
    const delegation = step.get('expression')
    if (!delegation.isYieldExpression({ delegate: true })) return
    const guard = delegation.get('argument')
    if (!guard.isCallExpression() || guard.node.arguments.length !== 2) return
    const check = guard.get('callee')
    if (!check.isIdentifier() || imported(check) !== 'ensure') return
    const [condition, factory] = guard.node.arguments
    if (
      !t.isExpression(condition) ||
      !t.isArrowFunctionExpression(factory) ||
      factory.async ||
      factory.params.length ||
      !t.isExpression(factory.body) ||
      !movable(condition) ||
      !movable(factory.body)
    )
      return
    guards.push(
      t.ifStatement(
        t.unaryExpression('!', condition),
        t.returnStatement(
          t.callExpression(t.cloneNode(helper('left')), [factory.body]),
        ),
      ),
    )
  }

  // A parameter is mutable. Its block must end before the recovery catch.
  const value = handler.scope.generateUidIdentifier('value')
  return t.blockStatement([
    t.variableDeclaration('let', [
      t.variableDeclarator(t.identifier(param.name), t.cloneNode(error)),
    ]),
    ...guards,
    // A bare returned function must keep its anonymous name.
    constDeclaration(
      value,
      t.sequenceExpression([t.numericLiteral(0), last.node.argument]),
    ),
    t.ifStatement(
      t.callExpression(t.cloneNode(helper('isEither')), [t.cloneNode(value)]),
      observe(t.cloneNode(value)),
    ),
    t.returnStatement(
      t.callExpression(t.cloneNode(helper('right')), [t.cloneNode(value)]),
    ),
  ])
}
