import type { NodePath } from '@babel/traverse'

import * as t from '@babel/types'

// Only move a small, single-use producer whose free names keep their bindings.
// A nested frame, mutation or direct eval needs a more general inliner.
function canMove(
  fn: NodePath<t.FunctionDeclaration>,
  site: NodePath<t.CallExpression>,
) {
  let safe = true
  fn.traverse({
    enter(path) {
      if (
        path.isFunction() ||
        path.isClass() ||
        path.isThisExpression() ||
        path.isMetaProperty() ||
        path.isTaggedTemplateExpression() ||
        path.isAssignmentExpression() ||
        path.isUpdateExpression()
      ) {
        safe = false
        path.stop()
      }
    },
    ReferencedIdentifier(path) {
      const name = path.node.name
      const binding = path.scope.getBinding(name)
      if (
        name === 'arguments' ||
        name === 'eval' ||
        (binding?.scope !== fn.scope && binding !== site.scope.getBinding(name))
      ) {
        safe = false
        path.stop()
      }
    },
  })
  return safe
}

function literalTag(payload: t.ObjectExpression) {
  let tag: string | undefined
  for (const prop of payload.properties) {
    if (!t.isObjectProperty(prop) || prop.computed) return
    if (
      t.isIdentifier(prop.key, { name: '_tag' }) ||
      t.isStringLiteral(prop.key, { value: '_tag' })
    ) {
      if (tag !== undefined || !t.isStringLiteral(prop.value)) return
      tag = prop.value.value
    }
  }
  return tag
}

function returnedCall(statement: t.Statement | undefined) {
  if (t.isBlockStatement(statement) && statement.body.length === 1)
    statement = statement.body[0]
  if (
    !t.isReturnStatement(statement) ||
    !t.isCallExpression(statement.argument)
  )
    return
  const call = statement.argument
  if (call.arguments.length === 1 && t.isIdentifier(call.callee)) return call
  return undefined
}

// Specialize a single early left({ _tag: ... }) followed by a final right.
// Evaluate arguments before binding parameters, and leave the producer's
// lexical block before entering the handler so neither can capture the other.
export function inlineProducer(
  site: NodePath<t.CallExpression>,
  input: t.Expression,
  tag: string,
  failure: t.Identifier,
  constructorName: (callee: NodePath<t.Identifier>) => string | undefined,
): t.Statement[] | undefined {
  if (!t.isCallExpression(input) || !t.isIdentifier(input.callee)) return
  const binding = site.scope.getBinding(input.callee.name)
  const fn = binding?.path
  if (
    !binding?.constant ||
    binding.references !== 1 ||
    !fn?.isFunctionDeclaration() ||
    !fn.parentPath.isProgram() ||
    fn.node.async ||
    fn.node.generator ||
    fn.node.params.length !== input.arguments.length ||
    fn.node.body.directives.length
  )
    return

  const body = fn.node.body.body
  const branch = body.findIndex((statement) => t.isIfStatement(statement))
  const test = body[branch]
  if (!t.isIfStatement(test) || test.alternate || branch >= body.length - 1)
    return
  const before = body.slice(0, branch)
  const after = body.slice(branch + 1, -1)
  if (
    !before.every(
      (s) =>
        t.isVariableDeclaration(s, { kind: 'const' }) ||
        t.isExpressionStatement(s),
    ) ||
    !after.every((s) => t.isExpressionStatement(s))
  )
    return
  const declined = returnedCall(test.consequent)
  const accepted = returnedCall(body.at(-1))
  const payload = declined?.arguments[0]
  if (
    !declined ||
    !accepted ||
    !t.isObjectExpression(payload) ||
    literalTag(payload) !== tag
  )
    return

  const imported = (call: t.CallExpression) => {
    if (!t.isIdentifier(call.callee)) return
    const spec = fn.scope.getBinding(call.callee.name)?.path
    if (spec?.isImportSpecifier()) return constructorName(spec.get('local'))
    return undefined
  }
  if (
    imported(declined) !== 'left' ||
    imported(accepted) !== 'right' ||
    !canMove(fn, site)
  )
    return

  const args: t.Statement[] = []
  const params: t.Statement[] = []
  for (const [i, parameter] of fn.node.params.entries()) {
    const arg = input.arguments[i]
    // Binding an anonymous function or class to a temporary would give
    // it a name that the original argument expression did not have.
    if (
      !t.isIdentifier(parameter) ||
      parameter.name === 'this' ||
      !(
        t.isIdentifier(arg) ||
        t.isCallExpression(arg) ||
        t.isMemberExpression(arg) ||
        t.isNumericLiteral(arg) ||
        t.isStringLiteral(arg) ||
        t.isBooleanLiteral(arg)
      )
    )
      return
    const local = site.scope.generateUidIdentifier(parameter.name)
    args.push(
      t.variableDeclaration('const', [t.variableDeclarator(local, arg)]),
    )
    params.push(
      t.variableDeclaration('const', [
        t.variableDeclarator(t.identifier(parameter.name), t.cloneNode(local)),
      ]),
    )
  }

  return [
    ...args,
    t.variableDeclaration('let', [t.variableDeclarator(t.cloneNode(failure))]),
    t.blockStatement([
      ...params,
      ...before.map((s) => t.cloneNode(s)),
      t.ifStatement(
        t.cloneNode(test.test),
        t.blockStatement([
          t.expressionStatement(
            t.assignmentExpression(
              '=',
              t.cloneNode(failure),
              t.cloneNode(payload),
            ),
          ),
        ]),
        t.blockStatement([
          ...after.map((s) => t.cloneNode(s)),
          t.returnStatement(t.cloneNode(accepted)),
        ]),
      ),
    ]),
  ]
}
