// «Agent Backlog» in bb's sidebar: the board as the page, the task and its agent
// thread as tabs in bb's own side panel, and a badge with what waits for you.
import {
  definePluginApp,
  experimental_useRpcQuery,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { BoardPage } from "./components/board";
import { RulesTab } from "./components/rules-tab";
import { AgentTab, TaskTab } from "./components/task-panel";
import { rpcContract } from "./contract";
import { taskIdFromSubPath } from "./lib/view";

function useNeedsMeBadge() {
  const { data } = experimental_useRpcQuery({ contract: rpcContract, method: "summary", input: null });
  if (data === undefined || data.needsMe === 0) return null;
  return {
    count: data.needsMe,
    tone: "warning" as const,
    label: `${data.needsMe} need you`,
  };
}

const hasTask = ({ subPath }: PluginNavPanelProps) => taskIdFromSubPath(subPath) !== null;

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "board",
    title: "Agent Backlog",
    icon: "Columns2",
    path: "board",
    component: BoardPage,
    experimental_useBadge: useNeedsMeBadge,
  });
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: "board" },
    availability: "fixed",
    id: "task",
    title: "Task",
    icon: "FileText",
    layout: "flush",
    component: TaskTab,
    useVisible: hasTask,
  });
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: "board" },
    availability: "fixed",
    id: "agent",
    title: "Agent",
    icon: "Bot",
    layout: "flush",
    component: AgentTab,
    useVisible: hasTask,
  });
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: "board" },
    // Not fixed: bb opens the panel by itself on the first fixed tab, and without
    // a task this was the only one.
    availability: "action",
    id: "rules",
    title: "Rules",
    icon: "SlidersHorizontal",
    layout: "flush",
    component: RulesTab,
  });
});
