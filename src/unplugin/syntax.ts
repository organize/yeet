import * as t from '@babel/types'

// Moving an expression out of its function can change these references.
// Conservatively keep direct eval even when the name might be shadowed.
export function readsFrame(node: t.Node): boolean {
  return (
    t.isThisExpression(node) ||
    (t.isMetaProperty(node) && node.meta.name === 'new') ||
    (t.isIdentifier(node) &&
      (node.name === 'arguments' || node.name === 'eval'))
  )
}

export function constDeclaration(
  id: t.Identifier,
  value: t.Expression,
): t.VariableDeclaration {
  return t.variableDeclaration('const', [
    t.variableDeclarator(t.cloneNode(id), value),
  ])
}

export function rejectedObject(cause: t.Expression): t.ObjectExpression {
  return t.objectExpression([
    t.objectProperty(t.identifier('_tag'), t.stringLiteral('Rejected')),
    t.objectProperty(t.identifier('cause'), t.cloneNode(cause)),
  ])
}
