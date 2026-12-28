/** Match ordinary Python import statements, including aliases and comma-separated imports. */
export function importsGmsh(source: string) {
  return /^[\t ]*(?:from[\t ]+gmsh(?:\.|[\t ]+import\b)|import[\t ]+(?:[\w.]+(?:[\t ]+as[\t ]+\w+)?[\t ]*,[\t ]*)*gmsh\b)/m.test(source);
}
