import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { type ViteDevServer, createServer, createServerModuleRunner } from 'vite';

import { viteFinal } from '../preset.ts';

const toPath = (name: string) => join(process.cwd(), 'virtual-src', name).replaceAll('\\', '/');

const component = ({
  name = 'Button',
  description = 'The label',
  text = 'v1',
  props = '',
}: { name?: string; description?: string; text?: string; props?: string } = {}) => `
  import * as React from 'react';
  type Props = {
    /** ${description} */
    label: string;
    ${props}
  };
  export const ${name} = (props: Props) => React.createElement('button', null, '${text}', props.label);
  // What React Fast Refresh adds to a file that only exports components.
  import.meta.hot.accept(() => globalThis.onFastRefresh('${name}'));
`;

const story = (name: string, from: string) =>
  `import { ${name} } from '${from}'; export default { component: ${name} };`;

const entry = (names: string[]) => `
  ${names.map((name) => `import ${name} from './${name}.stories.ts';`).join('\n')}
  export const stories = { ${names.join(', ')} };
  ${names
    .map(
      (name) => `import.meta.hot.accept('./${name}.stories.ts', (next) => {
        stories.${name} = next.default;
        globalThis.onStoryUpdate('${name}');
      });`
    )
    .join('\n')}
`;

let server: ViteDevServer | undefined;

async function startPreview(files: Record<string, string>) {
  const sources = new Map(Object.entries(files).map(([name, code]) => [toPath(name), code]));
  const onFastRefresh = vi.fn();
  const onStoryUpdate = vi.fn();
  vi.stubGlobal('onFastRefresh', onFastRefresh);
  vi.stubGlobal('onStoryUpdate', onStoryUpdate);

  const { plugins } = await viteFinal({}, {
    configDir: '/project/.storybook',
    presets: {
      apply: async (name: string) =>
        ({ features: { docgenServer: false }, typescript: { reactDocgen: 'react-docgen' } })[name],
    },
  } as unknown as Parameters<typeof viteFinal>[1]);

  server = await createServer({
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [
      {
        name: 'virtual-files',
        enforce: 'pre',
        resolveId: (id, importer) => {
          const path = id.startsWith('./') && importer ? join(importer, '..', id) : id;
          const file = path.replaceAll('\\', '/');
          return sources.has(file) ? file : undefined;
        },
        load: (id) => sources.get(id),
      },
      ...(plugins ?? []),
    ],
  });
  const runner = createServerModuleRunner(server.environments.ssr, { hmr: { logger: false } });
  const { stories } = await runner.import(toPath('entry.ts'));
  const send = vi.spyOn(server.environments.ssr.hot, 'send');

  return {
    onFastRefresh,
    onStoryUpdate,
    send,
    edit: (name: string, code: string) => {
      sources.set(toPath(name), code);
      server?.watcher.emit('change', toPath(name));
    },
    propsOf: (name: string) => stories[name].component.__docgenInfo?.props,
  };
}

describe('reactDocgenHmr', () => {
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it.each([
    ['directly', './Button.tsx'],
    ['through a barrel', './index.ts'],
  ])('updates the docgen a story reads when it imports the component %s', async (_, from) => {
    const preview = await startPreview({
      'entry.ts': entry(['Button']),
      'Button.stories.ts': story('Button', from),
      'index.ts': `export { Button } from './Button.tsx';`,
      'Button.tsx': component(),
    });
    expect(preview.propsOf('Button')).toEqual({
      label: expect.objectContaining({ description: 'The label' }),
    });

    preview.edit('Button.tsx', component({ description: 'The title' }));
    await vi.waitFor(() => expect(preview.onStoryUpdate).toHaveBeenCalledTimes(1));
    expect(preview.propsOf('Button').label.description).toBe('The title');

    preview.edit('Button.tsx', component({ props: `size: 'small' | 'large';` }));
    await vi.waitFor(() => expect(preview.onStoryUpdate).toHaveBeenCalledTimes(2));
    expect(Object.keys(preview.propsOf('Button'))).toEqual(['label', 'size']);

    preview.edit('Button.tsx', component({ props: 'size: number;' }));
    await vi.waitFor(() => expect(preview.onStoryUpdate).toHaveBeenCalledTimes(3));
    expect(preview.propsOf('Button').size.tsType).toEqual({ name: 'number' });

    preview.edit('Button.tsx', component());
    await vi.waitFor(() => expect(preview.onStoryUpdate).toHaveBeenCalledTimes(4));
    expect(Object.keys(preview.propsOf('Button'))).toEqual(['label']);
    expect(preview.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'full-reload' }));
  });

  it('leaves an edit that keeps the docgen to Fast Refresh', async () => {
    const preview = await startPreview({
      'entry.ts': entry(['Button']),
      'Button.stories.ts': story('Button', './Button.tsx'),
      'Button.tsx': component(),
    });

    preview.edit('Button.tsx', component({ text: 'v2' }));
    await vi.waitFor(() => expect(preview.onFastRefresh).toHaveBeenCalledTimes(1));
    // The server handles edits in order, so an update from the first edit would arrive before this one.
    preview.edit('Button.tsx', component({ text: 'v2', description: 'The new label' }));
    await vi.waitFor(() =>
      expect(preview.propsOf('Button').label.description).toBe('The new label')
    );

    expect(preview.onStoryUpdate).toHaveBeenCalledTimes(1);
  });

  it('updates the story when a component gains or loses all its docgen', async () => {
    // react-docgen finds no component here, so the docgen is what react-docgen-typescript adds.
    const withDocgen = (props?: string) => `
      export const Button = {};
      ${props ? `try { Button.__docgenInfo = { props: ${props} }; } catch {}` : ''}
      import.meta.hot.accept(() => {});
    `;
    const preview = await startPreview({
      'entry.ts': entry(['Button']),
      'Button.stories.ts': story('Button', './Button.ts'),
      'Button.ts': withDocgen(),
    });
    expect(preview.propsOf('Button')).toBeUndefined();

    preview.edit('Button.ts', withDocgen(`{ label: 'string' }`));
    await vi.waitFor(() => expect(preview.propsOf('Button')).toEqual({ label: 'string' }));

    preview.edit('Button.ts', withDocgen(`{ label: 'number' }`));
    await vi.waitFor(() => expect(preview.propsOf('Button')).toEqual({ label: 'number' }));

    preview.edit('Button.ts', withDocgen());
    await vi.waitFor(() => expect(preview.propsOf('Button')).toBeUndefined());
  });

  it('accepts a description that contains a docgen assignment', async () => {
    const preview = await startPreview({
      'entry.ts': entry(['Button']),
      'Button.stories.ts': story('Button', './Button.tsx'),
      'Button.tsx': component(),
    });

    const description = 'Sets; default.__docgenInfo = {}';
    preview.edit('Button.tsx', component({ description }));
    await vi.waitFor(() => expect(preview.propsOf('Button').label.description).toBe(description));
  });

  it('updates only the stories of the component whose docgen changed', async () => {
    const preview = await startPreview({
      'entry.ts': entry(['Button', 'Link']),
      'Button.stories.ts': story('Button', './Button.tsx'),
      'Link.stories.ts': story('Link', './Link.tsx'),
      'Button.tsx': component(),
      'Link.tsx': component({ name: 'Link' }),
    });

    preview.edit('Button.tsx', component({ description: 'The new label' }));
    await vi.waitFor(() => expect(preview.onStoryUpdate).toHaveBeenCalled());

    expect(preview.onStoryUpdate.mock.calls).toEqual([['Button']]);
  });
});
