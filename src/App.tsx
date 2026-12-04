import { startOperationsScheduler } from '@/store/customerOperationsStore';
/**
 * 应用入口（UI 改版 · 参考图外壳）：
 * 左侧 260px 中性侧栏（品牌 / 功能导航含独立文书库 / 新建 / 搜索 / 历史 / 底部角色与设置），
 * 右侧宽敞主区：助理页 = 宽对话（打开文书后为「对话 + 文书工作区」两列），文书库独立成页，
 * 其余导航页占满主内容区。原全宽业务页头移除，其承载项下移至侧栏底部。
 *
 * 路由：HashRouter（react-router-dom v7），URL hash 为导航唯一真相源；
 * 浏览器前进/后退直接生效；不合法路径回退到 /assistant。
 *
 * 反馈范式（固定规则，后续开发遵守）：
 *   - message      —— 轻量、无需用户决策的瞬时结果（成功 / 已保存 / 已导出）
 *   - notification —— 失败且需要用户处理，或需要携带描述与操作按钮
 *   - Modal.confirm / Popconfirm —— 破坏性操作二次确认（Popconfirm 用于行内，Modal.confirm 用于区块级）
 *   - Drawer       —— 承载表单、详情、设置等有内容的二级视图（size 按内容定）
 *   - Modal        —— 仅用于轻量确认与短表单
 *
 * 响应式：视口 ≤767px 时侧栏改为抽屉式（汉堡按钮 + 遮罩），由 matchMedia hook 驱动；
 * ≤1024px 只收缩助理区列宽，侧栏依旧常驻。
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Drawer, Spin } from 'antd';
import { Menu } from 'lucide-react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { NAV_PATH, useUrlNavSync } from '@/components/nav/navRoutes';
import { useDemoStore } from '@/store/demoStore';
import { useAgentAccess } from '@/hooks/useAgentAccess';
import { useSessionStore } from '@/store/sessionStore';
import { useConversationStore } from '@/store/conversationStore';
import { useActiveScope, useWorkspaceStore } from '@/store/workspaceStore';
import ChatPanel from '@/components/chat/ChatPanel';
import GlobalSidebar from '@/components/nav/GlobalSidebar';
import WorkspaceSync from '@/components/workspace/WorkspaceSync';
import EmbeddedResourceReportBridge from '@/components/chat/EmbeddedResourceReportBridge';
import { SHOW_DISASTER_EVENTS_LIBRARY } from '@/seed/prototypeVisibility';
import SplitResizer from '@/components/workspace/SplitResizer';
import SelectionAssist from '@/components/doc/SelectionAssist';
import { useIsCompact } from '@/hooks/useMediaQuery';

// URL 路径 → NavPage 映射表与「URL → store」单向同步都放在 navRoutes.ts，
// 路由表与代码内跳转共用同一套路径。

/** 工作区抽屉中按需渲染的面板。 */
const DocumentLibraryPage = lazy(() => import('@/components/workspace/DocumentLibraryPage'));
const DocumentWorkspace = lazy(() => import('@/components/workspace/DocumentWorkspace'));
const KnowledgePanel = lazy(() => import('@/components/workspace/KnowledgePanel'));
const NavPageContent = lazy(() => import('@/components/nav/NavPages').then(m => ({ default: m.NavPageContent })));
const DisasterEventsPage = lazy(() => import('@/components/events/DisasterEventsPage'));
const OriginalSystemWorkspace = lazy(() => import('@/components/workspace/OriginalSystemWorkspace'));
const PrintView = lazy(() => import('@/components/doc/PrintView'));
const MobileAssistantPreview = lazy(() => import('@/components/mobile/MobileAssistantPreview'));
const MobileWorkbenchHost = lazy(() => import('@/components/mobile/MobileWorkbenchHost'));
const Phase1HostPage = lazy(() => import('@/components/phase1/Phase1HostPage'));
const V2PrototypePage = lazy(() => import('@/pages/v2/V2PrototypePage'));
const EmpowermentConversation = lazy(() => import('@/pages/v2/chat/EmpowermentConversation'));
const DesktopPortalHost = lazy(() => import('@/components/phase1/DesktopPortalHost'));

/** 手机端预览页：独立全屏舞台，不走桌面侧栏外壳。 */
const MOBILE_PREVIEW_PATH = '/mobile';
/** 手机工作台嵌入页：仿安能通工作台 + 悬浮安小能。 */
const MOBILE_WORKBENCH_PATH = '/mobile-workbench';
/** 电脑端门户入口：四系统 + 安小能。 */
const DESKTOP_PORTAL_PATH = '/portal';
/** 一期系统嵌入页：原系统全屏背景 + 悬浮安小能，不走桌面侧栏外壳。 */
const PHASE1_HOST_PREFIX = '/phase1';
/** V2 独立原型：应急救援综合协调保障系统，不走安小能主壳。 */
const V2_PROTOTYPE_PREFIX = '/v2';
const ChatControlsPage = lazy(() => import('@/components/settings/ChatControlsPage'));
const ChatBubbleExamplesPage = lazy(() => import('@/components/settings/ChatBubbleExamplesPage'));

/** 工作区抽屉目标（资源/知识面板由对话任务卡触发的抽屉承载）。 */
export type WorkspaceTab = 'resource' | 'knowledge';

export default function AppRoot() {
  useEffect(() => startOperationsScheduler(), []);
  const storageWarning = useDemoStore((s) => s.storageWarning);
  const { directoryAgents } = useAgentAccess();
  const activeConversationId = useConversationStore((s) => s.activeConversationId);
  const conversations = useConversationStore((s) => s.conversations);
  const scope = useActiveScope();
  const workspaceOpen = useWorkspaceStore((s) => {
    const scopeState = s.scopes[scope];
    return !!scopeState && (scopeState.generating || scopeState.selection !== null);
  });

  // 知识面板仍用抽屉；资源与态势改入右侧工作区（与公文同槽）。
  const [panelDrawer, setPanelDrawer] = useState<'knowledge' | null>(null);
  const navigate = useNavigate();
  const openPanelDrawer = (target: 'resource' | 'knowledge', options?: { tab?: 'list' | 'map' }) => {
    if (target === 'resource') {
      useWorkspaceStore.getState().select(scope, { kind: 'resource', id: options?.tab ?? 'list' });
      navigate(NAV_PATH.assistant);
      return;
    }
    setPanelDrawer(target);
  };

  // URL 是导航的唯一权威；store 的 activeNav 只跟着 URL 走，用来驱动侧栏高亮。
  useUrlNavSync();
  const location = useLocation();

  // 刷新恢复：让业务上下文（事件/会话）对齐已持久化的 activeConversation
  useEffect(() => {
    const conversation = activeConversationId ? conversations[activeConversationId] : null;
    if (!conversation) return;
    const demo = useDemoStore.getState();
    if (conversation.eventId && conversation.eventId !== demo.currentEventId) {
      demo.switchEvent(conversation.eventId);
    }
    useSessionStore
      .getState()
      .ensureSessionForConversation(conversation.id, conversation.eventId ?? demo.currentEventId);
    // 仅挂载时执行一次（刷新后对齐已持久化的 activeConversation 与业务上下文）
  }, []);

  const sidebarCollapsed = useDemoStore((s) => s.sidebarCollapsed);

  // 窄屏（≤767px）下侧栏切换为抽屉式：需 JS 参与（遮罩 / 开关），无法纯 CSS 完成。
  // 阈值必须与 global.css 的 @media (max-width: 767px) 一致，否则 JS 状态与 CSS 定位脱节。
  const isCompact = useIsCompact();
  const [navOpen, setNavOpen] = useState(false);
  const navToggleRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const pendingNavFocusRef = useRef(false);

  // 路由变化时自动收起抽屉，避免切换页面后遮罩残留（不动焦点：导航后用户应在内容区继续操作）。
  useEffect(() => {
    setNavOpen(false);
  }, [location.pathname]);

  // 抽屉可访问性：打开时把焦点送进抽屉，Escape 关闭。
  // 手写抽屉不像 antd Drawer 自带焦点陷阱，这两件事必须自己补。

  // 关闭抽屉。真正的 focus() 放到下面的 effect 里执行 —— 关闭瞬间汉堡按钮
  // 还是 visibility:hidden，同步调用会静默失败，键盘用户就丢了位置。
  const closeNav = () => {
    pendingNavFocusRef.current = true;
    setNavOpen(false);
  };

  // 关闭后把焦点交还给汉堡按钮（手写抽屉没有 antd Drawer 的 focusTriggerAfterClose）。
  useEffect(() => {
    if (navOpen || !isCompact || !pendingNavFocusRef.current) return;
    pendingNavFocusRef.current = false;
    navToggleRef.current?.focus();
  }, [navOpen, isCompact]);

  useEffect(() => {
    if (!isCompact || !navOpen) return;
    sidebarRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      pendingNavFocusRef.current = true;
      setNavOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isCompact, navOpen]);

  // 折叠 inline style 只在非窄屏生效：inline style 优先级高于 media query，
  // 若在窄屏照常注入，width:0 会压掉 @media (max-width: 767px) 的抽屉定位
  //（1024px 那个块只做助理区三列→单列折叠，不含抽屉定位）。
  const sidebarStyle = useMemo(
    () => !isCompact && sidebarCollapsed
      ? { flex: '0 0 0', width: 0, borderRight: 'none', overflow: 'hidden' } as React.CSSProperties
      : undefined,
    [isCompact, sidebarCollapsed],
  );

  // 手机端预览：全屏舞台 + iPhone 边框，内嵌手机工作台入口页，不渲染桌面侧栏。
  if (location.pathname === MOBILE_PREVIEW_PATH) {
    return (
      <Suspense fallback={<div className="axn-mobile-preview" />}>
        <MobileAssistantPreview />
      </Suspense>
    );
  }

  // 手机工作台嵌入：安能通风格工作台背景 + 悬浮安小能。
  if (location.pathname === MOBILE_WORKBENCH_PATH) {
    return (
      <Suspense fallback={<div className="axn-mw-host" />}>
        <MobileWorkbenchHost />
      </Suspense>
    );
  }

  // 电脑端门户入口：截图氛围 + 五模块（最右安小能直达助理）。
  if (location.pathname === DESKTOP_PORTAL_PATH) {
    return (
      <Suspense fallback={<div className="axn-portal-host" />}>
        <DesktopPortalHost />
      </Suspense>
    );
  }

  const embedded = new URLSearchParams(location.search).get('embedded');
  const workflowKind = embedded?.startsWith('v2-workflow-') ? embedded.slice('v2-workflow-'.length) : undefined;
  if (location.pathname === NAV_PATH.assistant &&
      (workflowKind === 'resources' || workflowKind === 'orders' || workflowKind === 'plan' || workflowKind === 'summary')) {
    return (
      <Suspense fallback={<Spin />}>
        <EmpowermentConversation key={workflowKind} kind={workflowKind} />
      </Suspense>
    );
  }

  // V2 独立原型全屏展示，不套安小能侧栏。
  if (location.pathname === V2_PROTOTYPE_PREFIX || location.pathname.startsWith(`${V2_PROTOTYPE_PREFIX}/`)) {
    return (
      <Suspense fallback={<div className="v2-app" />}>
        <Routes>
          <Route path="/v2" element={<Navigate to="/v2/resources" replace />} />
          <Route path="/v2/:page" element={<V2PrototypePage />} />
        </Routes>
      </Suspense>
    );
  }

  // 一期系统嵌入：原系统为背景，右下角悬浮安小能（默认收起）。
  if (location.pathname === PHASE1_HOST_PREFIX || location.pathname.startsWith(`${PHASE1_HOST_PREFIX}/`)) {
    const phase1System = location.pathname.slice(PHASE1_HOST_PREFIX.length).replace(/^\//, '');
    if (!phase1System) {
      return <Navigate to={`${PHASE1_HOST_PREFIX}/coordination`} replace />;
    }
    return (
      <Suspense fallback={<div className="axn-phase1-host" />}>
        <Routes>
          <Route path="/phase1/:system?" element={<Phase1HostPage />} />
        </Routes>
      </Suspense>
    );
  }

  return (
    <div className="axn-shell">
      {/* 窄屏遮罩：点按关闭导航抽屉（纯装饰） */}
      {isCompact && navOpen && (
        <div
          className={`axn-shell-backdrop${navOpen ? ' is-open' : ''}`}
          aria-hidden="true"
          onClick={closeNav}
        />
      )}

      {/* 第一栏：全局导航 + 对话历史 + 底部角色/设置（窄屏下为抽屉）。
          tabIndex={-1} 只为让打开抽屉时能把焦点送进来，不参与 Tab 顺序。 */}
      <aside
        ref={sidebarRef}
        className={`axn-shell-sidebar${navOpen ? ' is-open' : ''}`}
        style={sidebarStyle}
        tabIndex={-1}
      >
        <GlobalSidebar onClose={isCompact ? closeNav : undefined} />
      </aside>

      {/* 窄屏汉堡按钮：打开导航抽屉 */}
      {isCompact && (
        <button
          ref={navToggleRef}
          type="button"
          className={`axn-shell-navtoggle${navOpen ? ' is-open' : ''}`}
          aria-label="打开导航"
          aria-expanded={navOpen}
          onClick={() => setNavOpen(true)}
        >
          <Menu />
        </button>
      )}

      {/* 主区：HashRouter 路由分发 */}
      <main className="axn-shell-main" inert={isCompact && navOpen}>
        {/* 常驻协调：即使文书库/工作区未挂载也观察真实草稿任务与模拟文书流程 */}
        <WorkspaceSync />

        {storageWarning && <div className="axn-shell-warning">{storageWarning}</div>}

        <Routes>
          <Route path="/assistant" element={
            <div className={`axn-assistant${workspaceOpen ? ' axn-assistant--split' : ''}`}>
              <div className="axn-chat-pane">
                <EmbeddedResourceReportBridge />
                <ChatPanel compact={workspaceOpen} onOpenDrawer={openPanelDrawer} />
              </div>
              {workspaceOpen && <SplitResizer />}
              {workspaceOpen && (
                <div className="axn-workspace-pane">
                  <Suspense><DocumentWorkspace /></Suspense>
                  <SelectionAssist scope=".axn-workspace-pane .axn-redhead-paper, .axn-workspace-pane .doc-paper-editing" />
                </div>
              )}
            </div>
          } />
          <Route
            path="/events"
            element={SHOW_DISASTER_EVENTS_LIBRARY
              ? <Suspense><DisasterEventsPage /></Suspense>
              : <Navigate to={NAV_PATH.assistant} replace />}
          />
          <Route path="/originalSystems/:system?" element={
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <Suspense><OriginalSystemWorkspace /></Suspense>
            </div>
          } />
          <Route path="/library" element={<Suspense><DocumentLibraryPage /></Suspense>} />
          <Route path="/settings/chat-controls" element={
            <div className="axn-controls-route" style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
              <Suspense fallback={<Spin />}><ChatControlsPage /></Suspense>
            </div>
          } />
          <Route path="/settings/chat-controls/examples" element={
            <div className="axn-controls-route" style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
              <Suspense fallback={<Spin />}><ChatBubbleExamplesPage /></Suspense>
            </div>
          } />
          <Route path="/projects" element={
            <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
              <Suspense><NavPageContent page="projects" /></Suspense>
            </div>
          } />
          <Route path="/agents" element={
            directoryAgents.length === 0 ? <Navigate key={location.key} to="/assistant" replace /> :
            <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
              <Suspense><NavPageContent page="agents" /></Suspense>
            </div>
          } />
          <Route path="/skills" element={
            <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
              <Suspense><NavPageContent page="skills" /></Suspense>
            </div>
          } />
          <Route path="/files" element={
            <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
              <Suspense><NavPageContent page="files" /></Suspense>
            </div>
          } />
          <Route path="/schedules" element={
            <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
              <Suspense><NavPageContent page="schedules" /></Suspense>
            </div>
          } />
          <Route path="/knowledge/*" element={
            <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
              <Suspense><NavPageContent page="knowledge" /></Suspense>
            </div>
          } />
          <Route path="*" element={<Navigate to="/assistant" replace />} />
        </Routes>
      </main>

      <Drawer title="建议与知识（模拟）" size={560} open={panelDrawer === 'knowledge'} onClose={() => setPanelDrawer(null)} destroyOnHidden>
        <Suspense>{panelDrawer === 'knowledge' && <KnowledgePanel />}</Suspense>
      </Drawer>
      <Suspense><PrintView /></Suspense>
    </div>
  );
}
