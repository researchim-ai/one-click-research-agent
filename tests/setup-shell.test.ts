// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
const state = vi.hoisted(() => ({ online: false, collapsed: false }));
vi.mock("../src/hooks/useAgent", () => {
  const noop = vi.fn(),
    snapshot = {
      messages: [],
      busy: false,
      downloadProgress: null,
      buildStatus: null,
      workspace: "/kept/project",
      setWorkspace: noop,
      contextUsage: null,
      tokensPerSecond: null,
      autoOpenFile: null,
      agentActivity: null,
      busyElapsedSec: 0,
      gpuResources: null,
      sendMessage: noop,
      startResearchRun: noop,
      resetChat: noop,
      pollStatus: noop,
      respondApproval: noop,
      cancel: noop,
      queuedMessages: [],
      removeQueuedMessage: noop,
      sessions: [],
      activeSessionId: "s",
      newSession: noop,
      switchToSession: noop,
      removeSession: noop,
      runningProjects: [],
      openRunningProject: noop,
    };
  return {
    useAgent: () => ({
      ...snapshot,
      status: {
        serverRunning: state.online,
        serverHealth: { status: state.online ? "ok" : "offline" },
      },
    }),
  };
});
vi.mock("../src/hooks/useEditor", () => ({
  useEditor: () => ({
    openFiles: [],
    activeFile: null,
    activeFilePath: null,
    openFile: vi.fn(),
    closeFile: vi.fn(),
    closeAll: vi.fn(),
    closeOthers: vi.fn(),
    refreshFile: vi.fn(),
    setActiveFilePath: vi.fn(),
  }),
}));
vi.mock("../src/hooks/useResizable", () => ({
  useResizable: () => ({
    size: 250,
    collapsed: state.collapsed,
    setCollapsed: vi.fn(),
    onMouseDown: vi.fn(),
  }),
}));
vi.mock("../src/hooks/useAgentTask", () => ({
  useAgentTask: () => ({ task: null, error: null }),
}));
vi.mock("../src/hooks/useRunActivity", () => ({
  useRunActivity: () => ({
    steps: [],
    toolStats: {},
    running: false,
    failedCount: 0,
  }),
}));
vi.mock("../src/components/Sidebar", () => ({
  Sidebar: (p: any) =>
    createElement(
      "div",
      { "data-testid": "files", "data-workspace": p.workspace },
      "FILE_TREE",
    ),
}));
vi.mock("../src/components/SetupWizard", () => ({
  SetupWizard: (p: any) =>
    createElement(
      "main",
      { "data-testid": "setup" },
      createElement(
        "button",
        { "data-testid": "skip-setup", onClick: p.onComplete },
        "Open workspace",
      ),
    ),
}));
vi.mock("../src/components/StatusBar", () => ({
  StatusBar: () => createElement("footer", { "data-testid": "statusbar" }),
}));
vi.mock("../src/components/TitleBar", () => ({
  TitleBar: (p: any) => createElement("header", null, p.children),
}));
vi.mock("../src/components/CodeEditor", () => ({ CodeEditor: () => null }));
vi.mock("../src/components/Terminal", () => ({ Terminal: () => null }));
vi.mock("../src/components/Chat", () => ({ Chat: () => null }));
vi.mock("../src/components/SettingsPanel", () => ({
  SettingsPanel: () => null,
}));
vi.mock("../src/components/MarkdownViewer", () => ({
  MarkdownViewer: () => null,
}));
vi.mock("../src/components/MediaViewer", () => ({ MediaViewer: () => null }));
vi.mock("../src/components/TaskStrip", () => ({ TaskStrip: () => null }));
vi.mock("../src/components/TaskDashboard", () => ({
  TaskDashboard: () => null,
}));
vi.mock("../src/components/SourcesPanel", () => ({ SourcesPanel: () => null }));
vi.mock("../src/components/ResearchArtifacts", () => ({
  ResearchArtifacts: () => null,
}));
vi.mock("../src/components/ResearchDashboard", () => ({
  ResearchDashboard: () => null,
}));
vi.mock("../src/components/NewResearchDialog", () => ({
  NewResearchDialog: () => null,
}));
vi.mock("../src/components/ResearchLibrary", () => ({
  ResearchLibrary: () => null,
}));
vi.mock("../src/components/RunActivityDrawer", () => ({
  RunActivityDrawer: () => null,
}));
vi.mock("../src/components/ProjectSettings", () => ({
  ProjectSettings: () => null,
}));
vi.mock("../src/components/SessionTabs", () => ({ SessionTabs: () => null }));
vi.mock("../src/components/EditorTabs", () => ({ EditorTabs: () => null }));
vi.mock("../src/components/DiffViewer", () => ({ DiffViewer: () => null }));
import { App } from "../src/App";
let root: ReturnType<typeof createRoot>, container: HTMLDivElement;
const flush = async (fn: () => unknown) => {
  await act(async () => {
    fn();
    await new Promise((r) => setTimeout(r, 0));
  });
};
async function mount() {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).api = {
    getConfig: async () => ({ appLanguage: "ru", generationMode: "instruct" }),
    onMenuAction: () => () => {},
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await flush(() => root.render(createElement(App)));
}
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  delete (window as any).api;
});
it.each([false, true])(
  "isolates setup from the file rail, divider and offline status when collapsed=%s",
  async (collapsed) => {
    state.online = false;
    state.collapsed = collapsed;
    await mount();
    expect(container.querySelector("[data-testid=setup]")).not.toBeNull();
    expect(container.querySelector("[data-testid=files]")).toBeNull();
    expect(container.querySelector('[title="Развернуть панель"]')).toBeNull();
    expect(container.querySelector(".resize-handle")).toBeNull();
    expect(container.querySelector("[data-testid=statusbar]")).toBeNull();
    state.online = true;
    await flush(() => root.render(createElement(App)));
    expect(container.querySelector("[data-testid=setup]")).toBeNull();
    if (collapsed)
      expect(
        container.querySelector('[title="Развернуть панель"]'),
      ).not.toBeNull();
    else
      expect(
        container
          .querySelector("[data-testid=files]")
          ?.getAttribute("data-workspace"),
      ).toBe("/kept/project");
    expect(container.querySelector(".resize-handle")).not.toBeNull();
    expect(container.querySelector("[data-testid=statusbar]")).not.toBeNull();
    state.online = false;
    await flush(() => root.render(createElement(App)));
    expect(container.querySelector("[data-testid=setup]")).toBeNull();
    expect(container.querySelector("[data-testid=statusbar]")).not.toBeNull();
  },
);
it("restores the same workspace after the user explicitly opens it without starting a model", async () => {
  state.online = false;
  state.collapsed = false;
  await mount();
  await flush(() =>
    (
      container.querySelector("[data-testid=skip-setup]") as HTMLButtonElement
    ).click(),
  );
  expect(container.querySelector("[data-testid=setup]")).toBeNull();
  expect(
    container
      .querySelector("[data-testid=files]")
      ?.getAttribute("data-workspace"),
  ).toBe("/kept/project");
});
