import type { NodePath } from '@babel/traverse'

import * as t from '@babel/types'

import { inlineProducer } from './producer.ts'

const excluded = new Set([
  'Rejected',
  'Suppressed',
  'CleanupFailed',
  'Aborted',
  '__proto__',
])

// Only arrow literals can move to the matching branch without evaluating
// user code later or changing the receiver seen by a handler.
function staticHandlers(object: t.ObjectExpression) {
  const handlers = new Map<string, t.ArrowFunctionExpression>()
  for (const prop of object.properties) {
    if (
      !t.isObjectProperty(prop) ||
      prop.computed ||
      !t.isArrowFunctionExpression(prop.value)
    )
      return
    const key = t.isIdentifier(prop.key)
      ? prop.key.name
      : t.isStringLiteral(prop.key)
        ? prop.key.value
        : undefined
    if (key === undefined || excluded.has(key) || handlers.has(key)) return
    handlers.set(key, prop.value)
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
  constructorName: (callee: NodePath<t.Identifier>) => string | undefined,
  helper: (key: 'left' | 'capture') => t.Identifier,
): boolean {
  const [input, object] = path.node.arguments
  if (
    path.node.arguments.length !== 2 ||
    !t.isExpression(input) ||
    !t.isObjectExpression(object)
  )
    return false
  const handlers = staticHandlers(object)
  if (!handlers) return false

  // A handler may return a pending outcome even without an async keyword.
  const observe = (value: t.Expression) => {
    const result = path.scope.generateUidIdentifier('result')
    return t.blockStatement([
      t.variableDeclaration('const', [t.variableDeclarator(result, value)]),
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
        t.callExpression(t.cloneNode(helper('left')), [
          t.objectExpression([
            t.objectProperty(t.identifier('_tag'), t.stringLiteral('Rejected')),
            t.objectProperty(t.identifier('cause'), t.cloneNode(cause)),
          ]),
        ]),
      ),
    ]),
  )
  const [first] = handlers
  if (path.parentPath.isReturnStatement() && handlers.length === 1 && first) {
    const [tag, handler] = first
    const statements = inlineProducer(path, input, tag, error, constructorName)
    if (statements) {
      // No Left escapes the producer. Only a nullish handler result needs
      // the original wrapper, and only the handler runs inside the catch.
      path.parentPath.replaceWith(
        t.blockStatement([
          ...statements,
          t.tryStatement(
            t.blockStatement([
              observe(
                t.logicalExpression(
                  '??',
                  t.callExpression(handler, [t.cloneNode(error)]),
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
      return true
    }
  }

  const field = (name: string) =>
    t.memberExpression(t.cloneNode(outcome), t.identifier(name))
  const pass = () => t.returnStatement(t.cloneNode(outcome))
  const cases = handlers.map(([tag, handler]) =>
    t.switchCase(t.stringLiteral(tag), [
      // Re-read the error for the call, as the runtime does after dispatch.
      observe(
        t.logicalExpression(
          '??',
          t.callExpression(handler, [field('error')]),
          t.cloneNode(outcome),
        ),
      ),
    ]),
  )
  const dispatch = [
    t.tryStatement(
      t.blockStatement([
        // Pending inputs use runtime dispatch after settlement. Indirect
        // invocation prevents the generated fallback being lowered again.
        t.ifStatement(
          t.binaryExpression(
            'in',
            t.stringLiteral('then'),
            t.cloneNode(outcome),
          ),
          t.returnStatement(
            t.callExpression(
              t.sequenceExpression([
                t.numericLiteral(0),
                t.cloneNode(path.node.callee as t.Identifier),
              ]),
              [t.cloneNode(outcome), t.cloneNode(object, true)],
            ),
          ),
        ),
        t.ifStatement(
          t.binaryExpression('===', field('_tag'), t.stringLiteral('Right')),
          pass(),
        ),
        t.variableDeclaration('const', [
          t.variableDeclarator(error, field('error')),
        ]),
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
    path.parentPath.replaceWith(
      t.blockStatement([
        t.variableDeclaration('const', [t.variableDeclarator(outcome, input)]),
        ...dispatch,
      ]),
    )
  } else {
    path.replaceWith(
      t.callExpression(
        t.arrowFunctionExpression([outcome], t.blockStatement(dispatch)),
        [input],
      ),
    )
  }
  return true
}
