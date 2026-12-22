import { createHash } from 'node:crypto';

import { createFilter } from '@rollup/pluginutils';
import type { Plugin, Rollup } from 'vite';

type Statement = Rollup.ProgramNode['body'][number];

// React Fast Refresh accepts the update of a file that only exports components, so the story file
// keeps the previous component and its docgen. This passes the update on to the importers when the
// docgen changed. Other edits stay with Fast Refresh, which keeps the component's state.
export function reactDocgenHmr(): Plugin {
  const filter = createFilter(/\.(mjs|tsx?|jsx?)$/, /node_modules\/.*/);

  return {
    name: 'storybook:react-docgen-hmr-plugin',
    apply: 'serve',
    // After the docgen plugins.
    enforce: 'post',
    transform(code, id) {
      if (!filter(id)) {
        return;
      }
      // Files without docgen need the code too, because an edit can add their first docgen.
      const docgen = code.includes('.__docgenInfo')
        ? docgenStatements(this.parse(code).body, code)
        : [];
      return { code: `${code}\n${invalidateOnChange(hash(docgen))}`, map: null };
    },
  };
}

// The `Button.__docgenInfo = …` statements, which react-docgen-typescript wraps in `try`.
const docgenStatements = (statements: Statement[], code: string): string[] =>
  statements.flatMap((statement) => {
    if (statement.type === 'TryStatement') {
      return docgenStatements(statement.block.body, code);
    }
    if (
      statement.type === 'ExpressionStatement' &&
      statement.expression.type === 'AssignmentExpression' &&
      statement.expression.left.type === 'MemberExpression' &&
      statement.expression.left.property.type === 'Identifier' &&
      statement.expression.left.property.name === '__docgenInfo'
    ) {
      const { start, end } = statement as Statement & { start: number; end: number };
      return code.slice(start, end);
    }
    return [];
  });

const hash = (docgen: string[]) =>
  createHash('sha256').update(docgen.join('\n')).digest('hex').slice(0, 16);

const invalidateOnChange = (docgen: string) => `
if (import.meta.hot) {
  const { data } = import.meta.hot;
  const previous = data.storybookDocgen;
  data.storybookDocgen = '${docgen}';
  if (previous !== undefined && previous !== data.storybookDocgen) {
    import.meta.hot.invalidate('The component docs changed');
  }
}`;
