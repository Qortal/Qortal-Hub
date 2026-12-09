import type { IpcMainInvokeEvent } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  coreDataDir,
  hostedFolderState,
  registerNodeDataFolderIpc,
  showHostedFolder,
  signatureFolder,
} from './node-data-folder';

const SIG =
  '2VHsRZBkPH9XLVr4igQnNhaTqe56DhiNpqEGHa1eWWehRXPLm1PV8kxuGAQMZWk3km1ybvvMVdNmwwSrH7sUmDJh';
let core = '';

beforeEach(async () => {
  core = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hub-node-data-'));
});

afterEach(async () => {
  await fs.promises.rm(core, { force: true, recursive: true });
});

describe('node data folders', () => {
  it("builds a publish's folder from its signature only", () => {
    expect(signatureFolder('/data', SIG)).toBe(
      path.join('/data', '2v', 'hs', SIG)
    );
    expect(signatureFolder('/data', '../../etc')).toBeNull();
    expect(signatureFolder('/data', `${SIG}/..`)).toBeNull();
    expect(signatureFolder('/data', 42)).toBeNull();
  });

  it("follows Core's dataPath setting, else its data folder", async () => {
    expect(await coreDataDir(core)).toBe(path.join(core, 'data'));
    await fs.promises.writeFile(
      path.join(core, 'settings.json'),
      JSON.stringify({ dataPath: 'elsewhere' })
    );
    expect(await coreDataDir(core)).toBe(path.join(core, 'elsewhere'));
  });

  it('opens a folder that exists, and nothing else', async () => {
    const show = vi.fn();
    expect(await showHostedFolder(core, SIG, show)).toBe('missing');
    expect(await showHostedFolder(null, SIG, show)).toBe('invalid');
    expect(await showHostedFolder(core, 'not a signature', show)).toBe(
      'invalid'
    );
    expect(show).not.toHaveBeenCalled();

    const folder = path.join(core, 'data', '2v', 'hs', SIG);
    await fs.promises.mkdir(folder, { recursive: true });
    expect(await showHostedFolder(core, SIG, show)).toBe('shown');
    expect(show).toHaveBeenCalledWith(folder);
  });

  it("says whether a publish's folder is still there", async () => {
    expect(await hostedFolderState(null, SIG)).toBe('unknown');
    // No data folder at all: Hub can't tell.
    expect(await hostedFolderState(core, SIG)).toBe('unknown');
    expect(await hostedFolderState(core, 'not a signature')).toBe('invalid');

    await fs.promises.mkdir(path.join(core, 'data'));
    expect(await hostedFolderState(core, SIG)).toBe('missing');

    await fs.promises.mkdir(path.join(core, 'data', '2v', 'hs', SIG), {
      recursive: true,
    });
    expect(await hostedFolderState(core, SIG)).toBe('present');
  });
});

describe('node data folder IPC', () => {
  type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
  // Stands in for setup.ts's requireMainShellEvent (its wiring is checked
  // below): it accepts the main window's event only.
  const MAIN_WINDOW = { sender: { id: 1 } } as IpcMainInvokeEvent;
  const OTHER_PAGE = { sender: { id: 2 } } as IpcMainInvokeEvent;
  const REFUSED = 'IPC is restricted to the Hub main document';
  const coreFolder = vi.fn<() => Promise<string | null>>();
  const show = vi.fn<(folder: string) => void>();
  let handlers: Map<string, Handler>;
  let folder = '';

  const call = async (
    event: IpcMainInvokeEvent,
    channel: string,
    ...args: unknown[]
  ) => handlers.get(channel)?.(event, ...args);

  beforeEach(async () => {
    handlers = new Map();
    coreFolder.mockReset();
    coreFolder.mockResolvedValue(core);
    show.mockReset();
    registerNodeDataFolderIpc({
      ipcMain: {
        handle: (channel, handler) => {
          handlers.set(channel, handler);
        },
      },
      checkSender: (event) => {
        if (event !== MAIN_WINDOW) throw new Error(REFUSED);
      },
      coreFolder,
      show,
    });
    folder = path.join(core, 'data', '2v', 'hs', SIG);
    await fs.promises.mkdir(folder, { recursive: true });
  });

  it("answers the main window: the folder's state, and the file manager at it", async () => {
    expect(await call(MAIN_WINDOW, 'nodeData:folderState', SIG)).toBe(
      'present'
    );
    expect(await call(MAIN_WINDOW, 'nodeData:showFolder', SIG)).toBe('shown');
    expect(show).toHaveBeenCalledWith(folder);
  });

  it('refuses any other sender before reading or opening anything', async () => {
    await expect(call(OTHER_PAGE, 'nodeData:folderState', SIG)).rejects.toThrow(
      REFUSED
    );
    await expect(call(OTHER_PAGE, 'nodeData:showFolder', SIG)).rejects.toThrow(
      REFUSED
    );
    // Core's folder wasn't even looked up.
    expect(coreFolder).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it("is given Hub's main document check where setup.ts registers it", () => {
    const file = path.join(__dirname, 'setup.ts');
    const setup = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    // The checkSender of each registerNodeDataFolderIpc call in setup.ts.
    const checks: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(setup) === 'registerNodeDataFolderIpc'
      ) {
        const [options] = node.arguments;
        const check =
          options && ts.isObjectLiteralExpression(options)
            ? options.properties.find(
                (property) => property.name?.getText(setup) === 'checkSender'
              )
            : undefined;
        checks.push(check ? check.getText(setup) : 'no checkSender');
      }
      ts.forEachChild(node, visit);
    };
    visit(setup);
    expect(checks).toEqual(['checkSender: requireMainShellEvent']);
  });
});
