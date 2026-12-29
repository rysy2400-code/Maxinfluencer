"use client";

import { isBinAdminAccount } from "../lib/auth/keyword-work-note-access.js";
import React, {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
} from "react";
import {
  TAB_STORAGE_KEYS,
  readTabItem,
  writeTabItem,
  removeTabItem,
  clearTabChatPersistence,
  migrateLegacyLocalStorageToTabOnce,
  migrateGlobalTabMessagesToSessionScopedOnce,
  clearLegacyLocalChatPersistence,
  readSessionScopedItem,
  writeSessionScopedItem,
} from "./tab-session-storage";
import { ChatSendUpIcon } from "./chat-send-up-icon";
import { ChatPaperclipIcon } from "./chat-paperclip-icon";
import { ChatAttachmentCard } from "./chat-attachment-card";
import {
  chatAttachmentDownloadHref,
  isAttachmentOnlyUserMessage,
  snapshotPickedFiles,
} from "./chat-file-utils";
import {
  MAX_CHAT_ATTACHMENTS,
  pickAcceptableAttachments,
  uploadCampaignExecutionAttachment,
  uploadChatAttachmentFile,
} from "./chat-attachment-upload";
import {
  CHAT_UPLOAD_FRIENDLY_LABEL,
  CHAT_UPLOAD_EXTENSIONS_LABEL,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "../lib/influencer/attachment-file-types.js";
import {
  inboundAttachmentDownloadUrl,
  inboundAttachmentPreviewUrl,
} from "../lib/influencer/inbound-attachment-urls.js";
import { formatDeliverablesSummary } from "../lib/execution/deliverables-resolution.js";
import { InboundAttachmentCard } from "./inbound-attachment-card";
import "./bin-chat-input.css";
import { SafeMarkdown } from "./components/SafeMarkdown";
import AccountBillingPanel from "./components/AccountBillingPanel";
import AdminAccountPanel from "./components/AdminAccountPanel";
import { sanitizeAnalysisMarkdownForDisplay } from "../lib/utils/sanitize-analysis-markdown.js";
import {
  avgViewsFromSnapshot,
  formatEcpmValue,
  medianViewsFromSnapshot,
} from "../lib/influencer/avg-views.js";
import { workNoteInfluencerLibraryLabel } from "../lib/influencer/resolve-campaign-platforms.js";
import { formatAdvertiserBalance } from "../lib/utils/advertiser-balance.js";
import {
  isExecutionUiCampaignStatus,
  shouldShowBinComputerPanel,
} from "../lib/campaign/execution-ui-status.js";
import {
  formatCountryForDisplay,
  isUnknownCountryValue,
} from "../lib/influencer/campaign-country-codes.js";
import { languageDisplayName } from "../lib/influencer/country-primary-language.js";
import { formatLanguageMix, formatPercent } from "../lib/influencer/display-labels.js";
import { needsCountryReview, partitionPendingPriceItems } from "../lib/execution/pending-price-items.js";
import { formatUsdAmount } from "../lib/billing/balance-messages.js";
import { resolveLatestInfluencerQuote } from "../lib/execution/quote-resolution.js";
import {
  isChatVisibleMessage,
  mergeSessionMessages,
  normalizeSessionMessagesForStorage,
  parseMessageTime,
  sortSessionMessagesByTime,
  stripNonChatMessages,
  stripForeignCampaignBlocks,
  trimMessagesBeforeSessionCreated,
} from "../lib/chat/session-messages.js";

/** 附件选择框 accept 属性（把 "a / b" 文案转成 "a,b"）。 */
const CHAT_UPLOAD_ACCEPT = CHAT_UPLOAD_EXTENSIONS_LABEL.replace(/\s*\/\s*/g, ",");

// Bin Logo 组件 - 使用创始人名字 "Bin"，纯 CSS 圆形徽标，避免 SVG 抗锯齿导致的未完全填充问题
function BinLogo({ size = 24 }) {
  const fontSize = Math.round(size * 0.45);
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: "50%",
        backgroundColor: "#0F172A",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        color: "#FFFFFF",
        fontSize,
        fontWeight: 600,
        fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif",
        lineHeight: 1
      }}
    >
      Bin
    </div>
  );
}

// 自适应高度的 textarea Hook：根据内容自动调整高度，最多不超过 maxHeight
// SSR 安全版 useLayoutEffect：服务端无 layout 概念，退化为 useEffect
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function useAutoResizeTextArea(value, maxHeight = 220) {
  const ref = useRef(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const next = Math.min(el.scrollHeight, maxHeight);
    el.style.height = `${next}px`;
  }, [value, maxHeight]);

  return ref;
}

/** 微信式未读数字徽标（红底白字，>99 显示 99+） */
function UnreadCountBadge({ count, title, size = "normal" }) {
  const n = Number(count) || 0;
  if (n <= 0) return null;
  const small = size === "small";
  return (
    <span
      title={title || `${n} 条未读`}
      style={{
        flexShrink: 0,
        minWidth: small ? 14 : 16,
        height: small ? 14 : 16,
        padding: small ? "0 4px" : "0 5px",
        borderRadius: 999,
        backgroundColor: "#F5222D",
        color: "#FFFFFF",
        fontSize: small ? 9 : 10,
        lineHeight: small ? "14px" : "16px",
        fontWeight: 600,
        textAlign: "center",
        boxSizing: "border-box",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      {n > 99 ? "99+" : n}
    </span>
  );
}

/** 侧栏会话行「⋯」更多菜单（悬停显隐由父级控制），对齐 DeepSeek 式交互 */
function CampaignSessionRowMenu({ sessionId, showTrigger, menuOpen, onToggleMenu, onRename, onDelete }) {
  return (
    <div
      data-session-menu-root={sessionId}
      style={{
        position: "relative",
        flexShrink: 0,
        alignSelf: "center",
        opacity: showTrigger ? 1 : 0,
        pointerEvents: showTrigger ? "auto" : "none",
        transition: "opacity 0.12s ease",
      }}
    >
      <button
        type="button"
        aria-label="更多操作"
        aria-expanded={menuOpen}
        onClick={(e) => {
          e.stopPropagation();
          onToggleMenu(e);
        }}
        onMouseDown={(e) => e.stopPropagation()}
        style={{
          background: "none",
          border: "none",
          cursor: "pointer",
          padding: "2px 6px",
          color: "#6B7280",
          fontSize: 15,
          lineHeight: 1,
          borderRadius: 6,
        }}
      >
        …
      </button>
      {menuOpen ? (
        <div
          role="menu"
          style={{
            position: "absolute",
            right: 0,
            top: "100%",
            marginTop: 4,
            minWidth: 128,
            background: "#FFFFFF",
            border: "1px solid #E5E7EB",
            borderRadius: 8,
            boxShadow: "0 8px 24px rgba(0,0,0,0.12)",
            zIndex: 80,
            padding: "4px 0",
            fontSize: 13,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              onRename();
            }}
            style={{
              display: "flex",
              alignItems: "center",
              width: "100%",
              padding: "8px 12px",
              border: "none",
              background: "transparent",
              cursor: "pointer",
              textAlign: "left",
              color: "#111827",
              fontSize: 13,
            }}
          >
            重命名
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            style={{
              display: "flex",
              alignItems: "center",
              width: "100%",
              padding: "8px 12px",
              border: "none",
              background: "transparent",
              cursor: "pointer",
              textAlign: "left",
              color: "#DC2626",
              fontSize: 13,
            }}
          >
            删除
          </button>
        </div>
      ) : null}
    </div>
  );
}

function usernameInitials(username) {
  const s = typeof username === "string" ? username.trim() : "";
  if (!s) return "?";
  if (/[\u4e00-\u9fff]/.test(s)) return s.slice(0, 1);
  const parts = s.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return s.slice(0, 2).toUpperCase();
}

/** 侧栏底部账户条 + 余额/充值/退出/切换账户菜单 */
function SidebarAccountMenu({
  user,
  menuOpen,
  onToggleMenu,
  onBilling,
  showBillingMenu,
  onRecharge,
  onLogout,
  showAboutMenu,
  onAbout,
  onCreateAccount,
  onTopUp,
  switchPanelOpen,
  onToggleSwitchPanel,
  switchQuery,
  onSwitchQueryChange,
  switchUsers,
  switchLoading,
  onSwitchToUser,
  onSwitchReset,
  isActingAs,
  realUser,
}) {
  const balanceLabel = formatAdvertiserBalance(user?.balance?.amount, user?.balance?.currency);
  const initials = usernameInitials(user?.username);
  const showAdminSwitch = !!(user?.isAdmin || user?.isCompanyAdmin);
  const switchSearchPlaceholder = user?.isAdmin ? "搜索公司或用户名" : "搜索用户名";

  return (
    <div data-account-menu-root style={{ position: "relative" }}>
      <button
        type="button"
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        onClick={onToggleMenu}
        style={{
          width: "100%",
          padding: "8px 10px",
          borderRadius: 8,
          border: "none",
          background: menuOpen ? "#F3F4F6" : "transparent",
          cursor: "pointer",
          display: "flex",
          alignItems: "center",
          gap: 10,
          textAlign: "left",
          transition: "background 0.15s ease",
        }}
        onMouseEnter={(e) => {
          if (!menuOpen) e.currentTarget.style.backgroundColor = "#F3F4F6";
        }}
        onMouseLeave={(e) => {
          if (!menuOpen) e.currentTarget.style.backgroundColor = "transparent";
        }}
      >
        <div
          style={{
            width: 30,
            height: 30,
            borderRadius: "50%",
            backgroundColor: "#E5E7EB",
            color: "#374151",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: 11,
            fontWeight: 600,
            flexShrink: 0,
            lineHeight: 1,
          }}
        >
          {initials}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: "#1F2937",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              lineHeight: 1.3,
            }}
          >
            {user?.username || "—"}
          </div>
          <div
            title={user?.companyName || ""}
            style={{
              fontSize: 10,
              color: "#9CA3AF",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              lineHeight: 1.3,
              marginTop: 2,
            }}
          >
            {user?.companyName || "—"}
          </div>
        </div>
        <div
          style={{
            flexShrink: 0,
            color: "#9CA3AF",
            fontSize: 10,
            lineHeight: 1,
            transform: menuOpen ? "rotate(180deg)" : "none",
            transition: "transform 0.15s ease",
          }}
          aria-hidden
        >
          ▾
        </div>
      </button>
      {menuOpen ? (
        <div
          role="menu"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: "100%",
            marginBottom: 4,
            background: "#FFFFFF",
            border: "1px solid #E5E7EB",
            borderRadius: 8,
            boxShadow: "0 8px 24px rgba(0,0,0,0.12)",
            zIndex: 90,
            padding: "4px 0",
            fontSize: 13,
            maxHeight: switchPanelOpen ? 320 : undefined,
            overflowY: switchPanelOpen ? "auto" : undefined,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              padding: "8px 12px",
              color: "#6B7280",
              fontSize: 12,
            }}
          >
            <span>账户余额</span>
            <span style={{ color: "#111827", fontWeight: 600, fontSize: 13 }}>{balanceLabel}</span>
          </div>
          {showAdminSwitch ? (
            <>
              <div style={{ height: 1, background: "#F3F4F6", margin: "2px 0" }} />
              {user?.isAdmin ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCreateAccount();
                    }}
                    style={{
                      display: "flex", alignItems: "center", width: "100%", padding: "8px 12px",
                      border: "none", background: "transparent", cursor: "pointer", textAlign: "left",
                      color: "#111827", fontSize: 13,
                    }}
                  >
                    创建账户
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={(e) => {
                      e.stopPropagation();
                      onTopUp();
                    }}
                    style={{
                      display: "flex", alignItems: "center", width: "100%", padding: "8px 12px",
                      border: "none", background: "transparent", cursor: "pointer", textAlign: "left",
                      color: "#111827", fontSize: 13,
                    }}
                  >
                    充值入账
                  </button>
                </>
              ) : null}
              <button
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSwitchPanel();
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  width: "100%",
                  padding: "8px 12px",
                  border: "none",
                  background: switchPanelOpen ? "#F9FAFB" : "transparent",
                  cursor: "pointer",
                  textAlign: "left",
                  color: "#111827",
                  fontSize: 13,
                }}
              >
                <span>切换账户</span>
                <span style={{ color: "#9CA3AF", fontSize: 10 }}>{switchPanelOpen ? "▴" : "▸"}</span>
              </button>
              {switchPanelOpen ? (
                <div style={{ padding: "0 8px 8px" }}>
                  <input
                    type="search"
                    value={switchQuery}
                    onChange={(e) => onSwitchQueryChange(e.target.value)}
                    placeholder={switchSearchPlaceholder}
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      width: "100%",
                      boxSizing: "border-box",
                      padding: "6px 8px",
                      borderRadius: 6,
                      border: "1px solid #E5E7EB",
                      fontSize: 12,
                      marginBottom: 6,
                    }}
                  />
                  {isActingAs && realUser ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSwitchReset();
                      }}
                      style={{
                        width: "100%",
                        padding: "6px 8px",
                        marginBottom: 6,
                        borderRadius: 6,
                        border: "1px solid #DBEAFE",
                        background: "#EFF6FF",
                        color: "#1D4ED8",
                        fontSize: 12,
                        cursor: "pointer",
                        textAlign: "left",
                      }}
                    >
                      切回 {realUser.username}（{realUser.companyName}）
                    </button>
                  ) : null}
                  {switchLoading ? (
                    <div style={{ padding: "6px 4px", color: "#9CA3AF", fontSize: 12 }}>加载中…</div>
                  ) : switchUsers.length === 0 ? (
                    <div style={{ padding: "6px 4px", color: "#9CA3AF", fontSize: 12 }}>无匹配账户</div>
                  ) : (
                    switchUsers.map((acc) => (
                      <button
                        key={acc.advertiserUserId}
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSwitchToUser(acc.advertiserUserId);
                        }}
                        style={{
                          display: "block",
                          width: "100%",
                          padding: "6px 8px",
                          border: "none",
                          borderRadius: 6,
                          background: "transparent",
                          cursor: "pointer",
                          textAlign: "left",
                          fontSize: 12,
                          color: "#374151",
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.background = "#F3F4F6";
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.background = "transparent";
                        }}
                      >
                        {user?.isAdmin ? `${acc.companyName} / ${acc.username}` : acc.username}
                      </button>
                    ))
                  )}
                </div>
              ) : null}
            </>
          ) : null}
          {showBillingMenu ? (
            <>
              <div style={{ height: 1, background: "#F3F4F6", margin: "2px 0" }} />
              <button
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.stopPropagation();
                  onBilling();
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  width: "100%",
                  padding: "8px 12px",
                  border: "none",
                  background: "transparent",
                  cursor: "pointer",
                  textAlign: "left",
                  color: "#111827",
                  fontSize: 13,
                }}
              >
                账户与账单
              </button>
            </>
          ) : null}
          <div style={{ height: 1, background: "#F3F4F6", margin: "2px 0" }} />
          <button
            type="button"
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              onRecharge();
            }}
            style={{
              display: "flex",
              alignItems: "center",
              width: "100%",
              padding: "8px 12px",
              border: "none",
              background: "transparent",
              cursor: "pointer",
              textAlign: "left",
              color: "#111827",
              fontSize: 13,
            }}
          >
            充值
          </button>
          {showAboutMenu ? (
            <button
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                onAbout();
              }}
              style={{
                display: "flex",
                alignItems: "center",
                width: "100%",
                padding: "8px 12px",
                border: "none",
                background: "transparent",
                cursor: "pointer",
                textAlign: "left",
                color: "#111827",
                fontSize: 13,
              }}
            >
              关于我们
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              onLogout();
            }}
            style={{
              display: "flex",
              alignItems: "center",
              width: "100%",
              padding: "8px 12px",
              border: "none",
              background: "transparent",
              cursor: "pointer",
              textAlign: "left",
              color: "#DC2626",
              fontSize: 13,
            }}
          >
            退出登录
          </button>
        </div>
      ) : null}
    </div>
  );
}

const STORAGE_KEY_MESSAGES = TAB_STORAGE_KEYS.MESSAGES;
const STORAGE_KEY_CONTEXT = TAB_STORAGE_KEYS.CONTEXT;
const STORAGE_KEY_CURRENT_SESSION_ID = TAB_STORAGE_KEYS.CURRENT_SESSION_ID;
const STORAGE_KEY_VERSION = TAB_STORAGE_KEYS.VERSION;
const MESSAGE_VERSION = "v2.4"; // v2.4: 加载/合并时按 session createdAt trim，防跨 Campaign 串对话

function cloneWelcomeMessages() {
  return [
    {
      role: "assistant",
      name: "Bin",
      content:
        "您好，我是Bin，告诉我您想推广的产品链接或产品名称，以及平台、地区、预算和其他要求。我会一起整理，等您确认后再发布。",
    },
  ];
}

/** 从 API / 缓存加载后：排序、去占位，并按会话创建时间 / 标题去掉误入的其他 Campaign 历史 */
function normalizeLoadedSessionMessages(rawMessages, sessionCreatedAt, sessionTitle) {
  const base = Array.isArray(rawMessages) ? rawMessages : cloneWelcomeMessages();
  let normalized = stripNonChatMessages(sortSessionMessagesByTime(base));
  if (sessionTitle) {
    normalized = stripForeignCampaignBlocks(normalized, sessionTitle);
  }
  if (sessionCreatedAt) {
    normalized = trimMessagesBeforeSessionCreated(normalized, sessionCreatedAt);
  }
  return normalized.length > 0 ? normalized : cloneWelcomeMessages();
}

/** 清除本标签页持久化的聊天状态（换账号登录 / 会话 id 无效时避免沿用他人超长对话导致 POST 创建会话失败） */
function clearChatPersistenceKeys() {
  clearTabChatPersistence();
  clearLegacyLocalChatPersistence();
}

function computeSessionPersistFingerprint(messages, context) {
  const normalized = normalizeSessionMessagesForStorage(
    Array.isArray(messages) ? messages : [],
    { keepStreaming: false }
  );
  return JSON.stringify({ messages: normalized, context: context || {} });
}

function rememberSessionPersistBaseline(snapshotRef, sessionId, messages, context) {
  snapshotRef.current = {
    sessionId,
    fingerprint: computeSessionPersistFingerprint(messages, context),
  };
}

function isSessionPersistDirty(snapshotRef, sessionId, messages, context) {
  const snap = snapshotRef.current;
  if (!sessionId || snap.sessionId !== sessionId) return true;
  return snap.fingerprint !== computeSessionPersistFingerprint(messages, context);
}

async function fetchSessionBundleFromServer(sessionId) {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    credentials: "include",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success || !data.session) {
    throw new Error(data.error || data.message || `HTTP ${res.status}`);
  }
  const loadedMessages = Array.isArray(data.session.messages)
    ? data.session.messages
    : cloneWelcomeMessages();
  const createdAt = data.session.createdAt || null;
  const sessionTitle = data.session.title || null;
  const normalized = normalizeLoadedSessionMessages(
    loadedMessages,
    createdAt,
    sessionTitle
  );
  const loadedContext = data.session.context || { workflowState: "idle" };
  return { messages: normalized, context: loadedContext, createdAt, title: sessionTitle };
}

/** 已发布会话：轮询服务端 Bin 自动消息（与 report-heartbeat 写入间隔对齐） */
const SESSION_MESSAGES_POLL_MS = 60_000;

/** 未读提示轮询间隔（方案约定 1 分钟） */
const UNREAD_POLL_MS = 60_000;

/** 微信式灰条：相邻有时间的消息间隔 ≥5 分钟或跨自然日 */
const CHAT_TIME_SEPARATOR_GAP_MS = 5 * 60 * 1000;

/** 时间统一按北京时间（Asia/Shanghai）展示：与访问者浏览器/服务器时区无关 */
const BEIJING_TIME_ZONE = "Asia/Shanghai";

/** 北京时间的自然日键（YYYY-MM-DD），用于跨时区判断同日与「今天/昨天」 */
function beijingDateKey(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: BEIJING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** 北京时间的年月日与时:分，供消息分隔条/工作笔记使用 */
function beijingDateParts(date) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: BEIJING_TIME_ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") === "24" ? "00" : get("hour"),
    minute: get("minute"),
  };
}

function isSameCalendarDay(a, b) {
  return beijingDateKey(a) === beijingDateKey(b);
}

function formatChatSeparatorTime(date) {
  const now = new Date();
  const d = date instanceof Date ? date : new Date(date);
  const p = beijingDateParts(d);
  const timeStr = `${p.hour}:${p.minute}`;

  const diffDays = Math.round(
    (Date.parse(beijingDateKey(now)) - Date.parse(beijingDateKey(d))) / 86400000
  );

  if (diffDays === 0) return `今天 ${timeStr}`;
  if (diffDays === 1) return `昨天 ${timeStr}`;
  if (p.year === beijingDateParts(now).year) {
    return `${Number(p.month)}月${Number(p.day)}日 ${timeStr}`;
  }
  return `${p.year}年${Number(p.month)}月${Number(p.day)}日 ${timeStr}`;
}

function shouldShowChatTimeSeparator(prevTime, nextTime) {
  if (!nextTime) return false;
  if (!prevTime) return true;
  if (!isSameCalendarDay(prevTime, nextTime)) return true;
  return nextTime.getTime() - prevTime.getTime() >= CHAT_TIME_SEPARATOR_GAP_MS;
}

function findPreviousTimestampedTime(messages, fromIndex) {
  for (let j = fromIndex - 1; j >= 0; j--) {
    const t = parseMessageTime(messages[j]?.createdAt);
    if (t) return t;
  }
  return null;
}

function buildChatRenderableItems(messages) {
  const items = [];
  if (!Array.isArray(messages)) return items;
  const sorted = sortSessionMessagesByTime(messages).filter(isChatVisibleMessage);
  for (let i = 0; i < sorted.length; i++) {
    const m = sorted[i];
    const msgTime = parseMessageTime(m?.createdAt);
    if (msgTime) {
      const prevTime = findPreviousTimestampedTime(sorted, i);
      if (shouldShowChatTimeSeparator(prevTime, msgTime)) {
        items.push({
          type: "separator",
          key: `sep-${i}-${msgTime.getTime()}`,
          label: formatChatSeparatorTime(msgTime),
        });
      }
    }
    items.push({ type: "message", key: `msg-${i}`, message: m, index: i });
  }
  return items;
}

function chatMessageCompletedAt() {
  return new Date().toISOString();
}

function ChatTimeSeparator({ label }) {
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        margin: "8px 0 16px",
      }}
    >
      <span
        style={{
          fontSize: 12,
          color: "#9CA3AF",
          lineHeight: 1.4,
          userSelect: "none",
        }}
      >
        {label}
      </span>
    </div>
  );
}

const EMPTY_WORK_LIVE_THINKING = Object.freeze({
  browserSteps: [],
  screenshots: [],
  influencerAnalyses: [],
  workNotes: [],
});

function workLiveHasRenderableContent(thinking) {
  if (!thinking || typeof thinking !== "object") return false;
  return (
    (Array.isArray(thinking.browserSteps) && thinking.browserSteps.length > 0) ||
    (Array.isArray(thinking.screenshots) && thinking.screenshots.length > 0) ||
    (Array.isArray(thinking.influencerAnalyses) &&
      thinking.influencerAnalyses.length > 0) ||
    (Array.isArray(thinking.workNotes) && thinking.workNotes.length > 0)
  );
}

function patchWorkLiveThinkingState(prev, updater) {
  const base =
    prev && typeof prev === "object" ? prev : { ...EMPTY_WORK_LIVE_THINKING };
  return updater({
    ...EMPTY_WORK_LIVE_THINKING,
    ...base,
    browserSteps: base.browserSteps || [],
    screenshots: base.screenshots || [],
    influencerAnalyses: base.influencerAnalyses || [],
    workNotes: base.workNotes || [],
  });
}

/** 工作笔记条目去重键：优先 taskId；缺失时勿仅用 keyword（多轮同词会误合并） */
function workNoteMergeKey(note) {
  if (!note || typeof note !== "object") return "";
  const tid = note.taskId ?? note.task_id;
  if (tid != null && String(tid).trim() !== "") {
    const n = Number(tid);
    if (!Number.isNaN(n)) return `id:${n}`;
  }
  const kw = String(note.keyword ?? "").trim();
  const t = String(note.time ?? "");
  return `kw:${kw}@${t}`;
}

/** 工作笔记列表按时间升序并截断（API 全量替换用） */
function sortKeywordWorkNotesChronological(notes) {
  const list = Array.isArray(notes) ? [...notes] : [];
  list.sort(
    (a, b) =>
      new Date(a?.time || 0).getTime() - new Date(b?.time || 0).getTime()
  );
  return list.slice(-60);
}

/** 同 campaign 内合并工作笔记增量（SSE 推送用） */
function mergeKeywordWorkNotesList(existing, incoming) {
  const map = new Map();
  for (const n of Array.isArray(existing) ? existing : []) {
    const key = workNoteMergeKey(n);
    if (key) map.set(key, n);
  }
  for (const n of Array.isArray(incoming) ? incoming : []) {
    const key = workNoteMergeKey(n);
    if (!key) continue;
    map.set(key, { ...map.get(key), ...n });
  }
  return sortKeywordWorkNotesChronological([...map.values()]);
}

/** 工作笔记展示：日期 + 时间（今天/昨天/具体日期 + 24h 时分秒） */
function formatWorkNoteDateTime(isoTime) {
  if (!isoTime) return "—";
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return "—";
  const now = new Date();
  const diffDays = Math.round(
    (Date.parse(beijingDateKey(now)) - Date.parse(beijingDateKey(d))) / 86400000
  );
  let dayPart;
  if (diffDays === 0) dayPart = "今天";
  else if (diffDays === 1) dayPart = "昨天";
  else {
    dayPart = d.toLocaleDateString("zh-CN", {
      timeZone: BEIJING_TIME_ZONE,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });
  }
  const timePart = d.toLocaleTimeString("zh-CN", {
    timeZone: BEIJING_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return `${dayPart} ${timePart}`;
}

function workNoteMetric(item, ...keys) {
  for (const key of keys) {
    const raw = item?.[key];
    if (raw == null || Number.isNaN(Number(raw))) continue;
    return Number(raw);
  }
  return null;
}

/** 关键词任务执行摘要（进行中 / finished / failed 时展示） */
function formatKeywordWorkNoteResult(item) {
  if (!item) return "";

  const searchFound = workNoteMetric(item, "searchFoundCount");
  const profileBrowsed = workNoteMetric(item, "profileBrowsedCount", "browsedCount");
  const analyzed = workNoteMetric(item, "analyzedCount", "extractedCount");
  const recommended = workNoteMetric(item, "recommendedCount", "matchedCount");
  const contactable = workNoteMetric(item, "contactableCount");
  const skipUnknown = item.platform === "youtube"
    ? 0
    : (workNoteMetric(item, "skipCountryUnknownCount") ?? 0);
  const skipMismatch = workNoteMetric(item, "skipCountryMismatchCount") ?? 0;
  const skipExisting = workNoteMetric(item, "skipExistingCandidateCount") ?? 0;
  const skipAboutEmail = workNoteMetric(item, "skipAboutEmailCount") ?? 0;
  const skipTotal = skipUnknown + skipMismatch + skipExisting + skipAboutEmail;

  const hasCore =
    searchFound != null ||
    profileBrowsed != null ||
    analyzed != null ||
    recommended != null ||
    contactable != null;
  if (!hasCore && skipTotal <= 0) return "";

  const parts = [];
  if (searchFound != null) parts.push(`已获取 ${searchFound} 位红人`);
  if (profileBrowsed != null) parts.push(`已浏览 ${profileBrowsed} 位主页`);
  if (analyzed != null) parts.push(`已分析 ${analyzed} 位`);
  if (recommended != null) parts.push(`${recommended} 位符合红人画像要求`);
  if (contactable != null) parts.push(`${contactable} 位可联系`);

  let text = parts.join("，");
  if (skipTotal > 0) {
    const skipParts = [`${skipTotal} 位红人跳过分析`];
    const detail = [];
    if (skipExisting > 0) detail.push(`${skipExisting} 位因候选已存在`);
    if (skipAboutEmail > 0) detail.push(`${skipAboutEmail} 位因 About 未识别到邮箱`);
    if (skipUnknown > 0) detail.push(`${skipUnknown} 位因国家未知`);
    if (skipMismatch > 0) {
      const reason = item.platform === "youtube" ? "国家或 Bio 语言不符合" : "国家不符合";
      detail.push(`${skipMismatch} 位因${reason}`);
    }
    if (detail.length) skipParts.push(`其中 ${detail.join("、")}`);
    text = text ? `${text}。${skipParts.join("，")}` : skipParts.join("，");
  }
  return text;
}

function buildTikTokProfileUrl(handle) {
  const u = String(handle || "")
    .trim()
    .replace(/^@/, "");
  if (!u) return "#";
  return `https://www.tiktok.com/@${encodeURIComponent(u)}`;
}

function buildInstagramProfileUrl(handle) {
  const u = String(handle || "")
    .trim()
    .replace(/^@/, "");
  if (!u) return "#";
  return `https://www.instagram.com/${encodeURIComponent(u)}/`;
}

function buildYoutubeProfileUrl(handle) {
  const u = String(handle || "")
    .trim()
    .replace(/^@/, "");
  if (!u) return "#";
  return `https://www.youtube.com/@${encodeURIComponent(u)}`;
}

function buildXProfileUrl(handle) {
  const u = String(handle || "")
    .trim()
    .replace(/^@/, "");
  if (!u) return "#";
  return `https://x.com/${encodeURIComponent(u)}`;
}

/** @returns {'Instagram'|'YouTube'|'TikTok'|'X'} */
function resolveInfluencerPlatform(item) {
  const raw = item?.platform ?? item?.Platform ?? "";
  const s = String(raw).trim().toLowerCase();
  if (s.includes("instagram") || s === "ig" || s === "ins") return "Instagram";
  if (s.includes("youtube") || s === "yt" || s === "ytb") return "YouTube";
  if (s === "x" || s.includes("twitter")) return "X";
  const url = String(item?.profileUrl || item?.profile_url || "").toLowerCase();
  if (url.includes("instagram.com")) return "Instagram";
  if (url.includes("youtube.com") || url.includes("youtu.be")) return "YouTube";
  if (url.includes("x.com") || url.includes("twitter.com")) return "X";
  return "TikTok";
}

function buildInfluencerProfileUrl(item) {
  const direct = item?.profileUrl || item?.profile_url;
  if (typeof direct === "string" && direct.trim().startsWith("http")) {
    return direct.trim();
  }
  const handle = item?.id || item?.username || item?.tiktok_username || "";
  const platform = resolveInfluencerPlatform(item);
  if (platform === "Instagram") return buildInstagramProfileUrl(handle);
  if (platform === "YouTube") return buildYoutubeProfileUrl(handle);
  if (platform === "X") return buildXProfileUrl(handle);
  return buildTikTokProfileUrl(handle);
}

function ExecutionProgressPlatformBadge({ platform }) {
  const isIg = platform === "Instagram";
  const isYt = platform === "YouTube";
  const isX = platform === "X";
  return (
    <span
      style={{
        fontSize: 10,
        fontWeight: 600,
        padding: "2px 7px",
        borderRadius: 999,
        backgroundColor: isIg ? "#FDF2F8" : isYt ? "#FEF2F2" : isX ? "#EFF6FF" : "#F3F4F6",
        color: isIg ? "#BE185D" : isYt ? "#B91C1C" : isX ? "#1D4ED8" : "#374151",
        border: `1px solid ${isIg ? "#F9A8D4" : isYt ? "#FECACA" : isX ? "#93C5FD" : "#D1D5DB"}`,
        whiteSpace: "nowrap",
        flexShrink: 0,
      }}
    >
      {isIg ? "Instagram" : isYt ? "YouTube" : isX ? "X" : "TikTok"}
    </span>
  );
}

/** 从评论分析 map 里取该红人的分析结果（key: platform:username，username 小写） */
function resolveCommentAnalysis(analysisMap, item) {
  if (!analysisMap || !item?.id) return null;
  const platform = resolveInfluencerPlatform(item) === "Instagram" ? "instagram" : "tiktok";
  return analysisMap[`${platform}:${String(item.id).toLowerCase()}`] || null;
}

/** 红人来源标签：用户导入 vs 平台发现 */
function ExecutionProgressSourceLabel({ source }) {
  const isUser = source === "user_upload";
  const isAlgorithm = source === "algorithm_recommendation";
  const backgroundColor = isUser ? "#ECFDF5" : isAlgorithm ? "#FFFBEB" : "#EEF2FF";
  const color = isUser ? "#047857" : isAlgorithm ? "#92400E" : "#4338CA";
  const borderColor = isUser ? "#A7F3D0" : isAlgorithm ? "#FDE68A" : "#C7D2FE";
  return (
    <span
      style={{
        fontSize: 10,
        fontWeight: 500,
        padding: "1px 6px",
        borderRadius: 6,
        backgroundColor,
        color,
        border: `1px solid ${borderColor}`,
        whiteSpace: "nowrap",
        flexShrink: 0,
      }}
    >
      来源：{isUser ? "用户" : isAlgorithm ? "系统算法推荐" : "平台"}
    </span>
  );
}

function formatAnalysisSnippet(v) {
  if (v == null || v === "") return "—";
  if (typeof v === "string") return v.length > 900 ? `${v.slice(0, 900)}…` : v;
  try {
    const s = JSON.stringify(v, null, 2);
    return s.length > 900 ? `${s.slice(0, 900)}…` : s;
  } catch {
    return String(v);
  }
}

/** 粉丝/播放等指标：抓取链路常为 { count, display }，不可直接作为 React 子节点渲染 */
function formatInfluencerStat(v) {
  if (v == null || v === "") return "—";
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    if (typeof v.display === "string" && v.display.trim()) return v.display.trim();
    if (typeof v.count === "number" && Number.isFinite(v.count)) {
      return v.count.toLocaleString();
    }
    return "—";
  }
  if (typeof v === "number" && Number.isFinite(v)) return v.toLocaleString();
  return String(v);
}

/** 已发布视频平台标识 → 展示样式（固定顺序：YouTube → Instagram → TikTok → X） */
const PUBLISHED_PLATFORM_META = {
  youtube: { label: "YouTube", bg: "#FEF2F2", fg: "#B91C1C", border: "#FECACA" },
  instagram: { label: "Instagram", bg: "#FDF2F8", fg: "#BE185D", border: "#F9A8D4" },
  tiktok: { label: "TikTok", bg: "#F3F4F6", fg: "#111827", border: "#D1D5DB" },
  x: { label: "X", bg: "#EFF6FF", fg: "#1D4ED8", border: "#93C5FD" },
};
const PUBLISHED_PLATFORM_ORDER = ["youtube", "instagram", "tiktok", "x"];

function publishedPlatformFromUrl(url) {
  const s = String(url || "").toLowerCase();
  if (s.includes("youtu.be") || s.includes("youtube.com")) return "youtube";
  if (s.includes("instagram.com")) return "instagram";
  if (s.includes("tiktok.com")) return "tiktok";
  if (s.includes("x.com") || s.includes("twitter.com")) return "x";
  return "unknown";
}

function formatPublishedUpdatedAt(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", {
    timeZone: BEIJING_TIME_ZONE,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/**
 * 「已发布视频」卡片的多平台区块：按平台分行展示 链接 / 投流码 / 播放·赞·评，
 * CPM 只保留合计（合作费用 ÷ 全平台合计播放）。老数据无 publishedVideos 时降级为单条。
 */
function ExecutionProgressPublishedVideos({ item }) {
  const raw = Array.isArray(item?.publishedVideos) ? item.publishedVideos : [];
  let videos = raw.filter((v) => v && (v.url || v.promoCode));

  if (!videos.length) {
    const legacyUrl =
      item?.executionVideoLink || item?.videoLink || item?.video_link || "";
    const legacyCode = item?.promoCode || item?.adcode || "";
    if (legacyUrl || legacyCode) {
      videos = [
        {
          platform: publishedPlatformFromUrl(legacyUrl),
          url: legacyUrl,
          promoCode: legacyCode,
          metrics: {
            views: item?.views,
            viewsDisplay: item?.views,
            likes: item?.likes,
            likesDisplay: item?.likes,
            comments: item?.comments,
            commentsDisplay: item?.comments,
            updatedAt: item?.metricsUpdatedAt,
          },
          metricsError: item?.metricsFetchError || null,
        },
      ];
    }
  }

  if (!videos.length) {
    return (
      <>
        <div style={{ color: "#6B7280" }}>已发布视频</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
          <span style={{ color: "#6B7280" }}>—</span>
        </div>
      </>
    );
  }

  const ordered = [...videos].sort((a, b) => {
    const ia = PUBLISHED_PLATFORM_ORDER.indexOf(a.platform);
    const ib = PUBLISHED_PLATFORM_ORDER.indexOf(b.platform);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  const totalCpm =
    item?.publishedCpm != null
      ? item.publishedCpm
      : item?.cpm != null && item.cpm !== ""
        ? Number(item.cpm)
        : null;

  return (
    <>
      <div style={{ color: "#6B7280" }}>已发布视频</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
        {ordered.map((entry, idx) => {
          const meta =
            PUBLISHED_PLATFORM_META[entry.platform] ||
            {
              label: entry.platform && entry.platform !== "unknown" ? entry.platform : "其他平台",
              bg: "#F3F4F6",
              fg: "#374151",
              border: "#D1D5DB",
            };
          const metrics = entry.metrics || {};
          const hasMetrics =
            metrics.views != null ||
            metrics.likes != null ||
            metrics.comments != null;
          const failed = !hasMetrics && entry.metricsError;
          const updatedAt = formatPublishedUpdatedAt(metrics.updatedAt);
          return (
            <div
              key={`${entry.platform}-${entry.url || idx}`}
              style={{
                border: "1px solid #EEF0F3",
                borderRadius: 8,
                backgroundColor: "#FAFAFB",
                padding: "7px 9px",
                display: "flex",
                flexDirection: "column",
                gap: 3,
                minWidth: 0,
              }}
            >
              <div
                style={{
                  display: "flex",
                  gap: 6,
                  alignItems: "baseline",
                  minWidth: 0,
                }}
              >
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    padding: "1px 6px",
                    borderRadius: 999,
                    backgroundColor: meta.bg,
                    color: meta.fg,
                    border: `1px solid ${meta.border}`,
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  {meta.label}
                </span>
                {entry.url ? (
                  <a
                    href={entry.url}
                    target="_blank"
                    rel="noreferrer"
                    title={entry.url}
                    style={{
                      color: "#4F46E5",
                      flex: "1 1 0",
                      minWidth: 0,
                      wordBreak: "break-all",
                      overflowWrap: "anywhere",
                      lineHeight: 1.45,
                      textDecoration: "none",
                    }}
                  >
                    {entry.url}
                  </a>
                ) : (
                  <span style={{ flex: "1 1 0", minWidth: 0, color: "#6B7280" }}>—</span>
                )}
              </div>
              <div style={{ color: "#6B7280", lineHeight: 1.5 }}>
                投流码: {entry.promoCode || "—"}
              </div>
              <div style={{ color: "#6B7280", lineHeight: 1.5 }}>
                {failed ? (
                  <>播放 — · 赞 — · 评 — · 数据抓取失败（将重试）</>
                ) : (
                  <>
                    播放 {formatInfluencerStat(metrics.viewsDisplay ?? metrics.views)}
                    {" · "}赞 {formatInfluencerStat(metrics.likesDisplay ?? metrics.likes)}
                    {" · "}评 {formatInfluencerStat(metrics.commentsDisplay ?? metrics.comments)}
                    {updatedAt ? ` · ${updatedAt} 更新` : ""}
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
        <span style={{ color: "#6B7280", minWidth: 86, flexShrink: 0 }}>合计 CPM</span>
        <span style={{ flex: 1 }}>
          {totalCpm != null && Number.isFinite(Number(totalCpm))
            ? Number(totalCpm).toLocaleString("en-US", { maximumFractionDigits: 2 })
            : "—"}
        </span>
      </div>
    </>
  );
}

/** 账号国家：搜索任务执行时从红人主页抓取到的国家（平台证据） */
function resolveAccountCountry(item) {
  const v =
    item?.accountCountry ??
    item?.account_country ??
    item?.videoPublishCountry ??
    item?.video_publish_country;
  if (v == null || v === "") return null;
  const country = String(v).trim();
  if (!country || country.toLowerCase() === "country_unknown") return null;
  return country;
}

/** 居住国家：红人在邮件里本人确认的常住地 */
function resolveResidenceCountry(item) {
  const v = item?.residenceCountry ?? item?.residence_country;
  if (v == null || v === "") return null;
  const country = String(v).trim();
  if (!country || country.toLowerCase() === "country_unknown") return null;
  return country;
}

/** 卡片「语言」列：红人主页简介语言（推断不出显示 —） */
function resolveBioLanguageLabel(item) {
  const code =
    item?.bioLanguage ??
    item?.bio_language ??
    item?.profile_data?.bioLanguage ??
    null;
  const raw = code == null ? "" : String(code).trim();
  if (!raw) return "—";
  return languageDisplayName(raw);
}

function formatGmvStat(item) {
  const display =
    item?.gmvDisplay ??
    item?.gmv_display ??
    item?.affiliateMetrics?.gmvDisplay ??
    null;
  if (display != null && String(display).trim()) return String(display).trim();

  const raw = item?.gmv;
  if (raw == null || raw === "") return "—";
  const n = Number(raw);
  if (!Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${Math.round(n).toLocaleString()}`;
}

function formatExecutionTimeBeijing(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** 待审核价格：最新回复（Asia/Shanghai，文案不标注时区） */
function ExecutionProgressLastReplyTime({ at }) {
  const text = formatExecutionTimeBeijing(at);
  return (
    <div style={{ fontSize: 11, color: "#6B7280" }}>
      最新回复 {text || "—"}
    </div>
  );
}

/**
 * 执行进度卡片数据行：
 *   账号国家 · 居住国家 · 语言
 *   粉丝 · 播放(平均数) · 播放(中位数) · GMV
 *   点赞率 · 评论率 · 高质量互动评论 · 购买意愿互动评论   （待审核价格）
 *   受众语言                                             （待审核价格）
 */
function ExecutionProgressMetricsLine({ item, commentAnalysis = null, showCommentMetrics = false }) {
  const accountCountryRaw = resolveAccountCountry(item);
  const accountCountry =
    formatCountryForDisplay(accountCountryRaw) ??
    (isUnknownCountryValue(accountCountryRaw) ? "—" : accountCountryRaw) ??
    "—";
  const residenceCountryRaw = resolveResidenceCountry(item);
  const residenceCountry =
    formatCountryForDisplay(residenceCountryRaw) ??
    (isUnknownCountryValue(residenceCountryRaw) ? "—" : residenceCountryRaw) ??
    "—";
  const language = resolveBioLanguageLabel(item);
  const followers = formatInfluencerStat(
    item?.followers ?? item?.followerCount ?? item?.follower_count
  );
  const views = formatInfluencerStat(
    item?.avg_views ?? item?.avgViews ?? item?.views
  );
  const gmv = formatGmvStat(item);
  // 优先用带 K/M 的展示串（与「播放(平均数)」同一格式），其次回退到数值
  const medianViews = formatInfluencerStat(
    item?.medianViewsDisplay ??
      item?.median_views_display ??
      item?.views?.medianDisplay ??
      item?.medianViews ??
      item?.median_views
  );
  const likeRate = formatPercent(item?.likeRate ?? item?.like_rate);
  const commentRate = formatPercent(item?.commentRate ?? item?.comment_rate);
  const audienceLanguage = formatLanguageMix(commentAnalysis?.languageMix);
  return (
    <>
      <div style={{ fontSize: 11, color: "#6B7280" }}>
        账号国家 {accountCountry} · 常住国家 {residenceCountry} · 语言 {language}
        {showCommentMetrics && <div>
          受众国家 {item.audienceInfo?.countries?.map(row =>
            (formatCountryForDisplay(row.country) || row.country) + (row.percent == null ? "" : " " + row.percent + "%")
          ).join("、") || "—"} · {{matched:"国家匹配", missing:"待补充国家信息", mismatch:"国家不匹配", unrestricted:"未限定国家"}[item.countryReview]}
          {item.audienceInfo?.screenshotId && <a style={{ marginLeft: 6 }} target="_blank" rel="noreferrer"
            href={`/api/influencers/inbound-attachments/${encodeURIComponent(item.audienceInfo.screenshotId)}`}>
            受众截图{item.audienceInfo.extractionStatus === "unreadable" ? "（未识别）" : ""}
          </a>}
        </div>}
      </div>
      <div style={{ fontSize: 11, color: "#6B7280" }}>
        粉丝 {followers} · 播放(平均数) {views} · 播放(中位数) {medianViews} · GMV {gmv}
      </div>
      {showCommentMetrics ? (
        <>
          <div style={{ fontSize: 11, color: "#6B7280" }}>
            点赞率 {likeRate} · 评论率 {commentRate} · 高质量评论{" "}
            {formatPercent(commentAnalysis?.qualityCommentRatio)} · 购买意愿评论{" "}
            {formatPercent(commentAnalysis?.purchaseIntentRatio)}
          </div>
          <div style={{ fontSize: 11, color: "#6B7280" }}>
            受众语言 {audienceLanguage || "—"}
          </div>
        </>
      ) : null}
    </>
  );
}

/** 执行进度 Tab：支持导出 Excel 的阶段（不含「已分析」） */
const EXECUTION_EXPORTABLE_STAGES = new Set([
  "contacted",
  "pendingPrice",
  "pendingSample",
  "pendingDraft",
  "published",
]);

/** 执行进度各阶段列（与后端 EXECUTION_STATUS_COLUMN_KEYS 对齐） */
const EXECUTION_STAGE_COLUMN_KEYS = [
  "contacted",
  "pendingPrice",
  "pendingShippingAddress",
  "pendingSample",
  "pendingDraft",
  "published",
];

/** 执行进度各阶段展示名（tab 标题与定位提示共用同一份文案） */
const EXECUTION_STAGE_TITLES = {
  analyzed: "已分析红人",
  contacted: "待红人报价",
  pendingPrice: "待审核价格",
  pendingSample: "待寄样品",
  pendingDraft: "待审核草稿",
  published: "已发布视频",
};

const EXECUTION_CACHE_TTL_MS = 20_000;

  /** 已分析列表分组：推荐 = 显式推荐 true，或 isRecommended 未置 false 且 shouldContact；否则为不推荐 */
function partitionAnalyzedCandidates(items) {
  const recommendedItems = [];
  const notRecommendedItems = [];
  for (const item of items || []) {
    const ir = item?.matchAnalysis?.isRecommended;
    const inRecommended =
      ir === true || ((ir == null || ir === undefined) && item?.shouldContact);
    (inRecommended ? recommendedItems : notRecommendedItems).push(item);
  }
  return { recommendedItems, notRecommendedItems };
}

/** 执行进度阶段内子 Tab（待审核/已拒绝、推荐/不推荐） */
function ExecutionProgressSubTabs({ tabs, activeKey, onChange }) {
  if (!tabs.length) return null;
  return (
    <div
      style={{
        flexShrink: 0,
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 6,
        rowGap: 4,
        padding: "2px 0 6px",
      }}
    >
      {tabs.map((tab) => {
        const isActive = tab.key === activeKey;
        return (
          <button
            key={tab.key}
            type="button"
            onClick={() => onChange(tab.key)}
            style={{
              padding: "3px 10px",
              borderRadius: 999,
              border: isActive ? "1px solid #4F46E5" : "1px solid #E5E7EB",
              backgroundColor: isActive ? "#EEF2FF" : "#FFFFFF",
              color: isActive ? "#3730A3" : "#4B5563",
              fontSize: 11,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
            }}
          >
            <span>
              {tab.label}（{tab.count}）
            </span>
            <UnreadCountBadge
              count={tab.badge}
              size="small"
              title="有新的红人沟通记录"
            />
          </button>
        );
      })}
    </div>
  );
}

const DELIVERABLE_KIND_LABEL = {
  script: "脚本",
  video_draft: "视频草稿",
  published: "发布链接",
};

/** 交付时间线条目的动作文案（如：提交脚本 / 脚本修改意见 / 通过脚本 / 提交发布链接） */
function executionDeliverableTypeLabel(entry) {
  const kind = DELIVERABLE_KIND_LABEL[entry?.kind] || "交付物";
  switch (entry?.type) {
    case "submitted":
      return `提交${kind}`;
    case "feedback":
      return kind === "脚本" ? "脚本修改意见" : `${kind}修改意见`;
    case "approved":
      return kind === "脚本" ? "通过脚本" : `通过${kind}`;
    case "published_link":
      return "提交发布链接";
    default:
      return entry?.type || "";
  }
}

const COMMUNICATION_REQUEST_TYPE_LABEL = {
  adjust_price: "价格/条款",
  delay_publish: "排期",
  change_content: "内容/脚本",
  other: "其他",
};

function communicationRoleLabel(role) {
  if (role === "advertiser") return "品牌方";
  if (role === "influencer") return "红人";
  if (role === "system") return "系统";
  return "—";
}

function communicationQuoteTypeLabel(entry) {
  switch (entry?.type) {
    case "counter":
      return "还价";
    case "quote_rejected":
      return "拒绝报价";
    case "reopen":
      return "撤销拒绝";
    case "budget_closed":
      return "合作结束";
    case "counter_reply":
      return "回复还价";
    case "counter_declined":
      return "拒绝还价";
    case "counter_accepted":
      return "接受还价";
    case "option":
    case "quote_submitted":
      return "报价";
    default:
      return entry?.type || "记录";
  }
}

function communicationSpecialStatusLabel(entry) {
  const status = String(entry?.specialRequestStatus || "").toLowerCase();
  const eventStatus = String(entry?.eventStatus || "").toLowerCase();
  if (eventStatus === "failed") return "处理失败";
  if (eventStatus === "pending" || eventStatus === "processing") return "处理中";
  if (status === "pending_creator") return "待红人确认";
  if (status === "pending_brand") return "待品牌方决策";
  if (status === "resolved") return "已达成一致";
  if (eventStatus === "succeeded") return "已同步";
  return status || eventStatus || "";
}

function communicationEntryHeadline(entry) {
  const roleLabel = communicationRoleLabel(entry?.role);
  let typeLabel = "";
  if (entry?.source === "quote") {
    typeLabel = communicationQuoteTypeLabel(entry);
  } else if (entry?.source === "deliverable") {
    typeLabel = executionDeliverableTypeLabel(entry);
  } else if (entry?.source === "shipping") {
    typeLabel = entry?.type === "confirmed" ? "确认寄样地址" : "提供寄样地址";
  } else if (entry?.source === "special_request") {
    if (entry?.type === "ask") {
      const requestLabel = COMMUNICATION_REQUEST_TYPE_LABEL[entry?.requestType];
      typeLabel = requestLabel
        ? `发起特殊请求（${requestLabel}）`
        : "发起特殊请求";
    } else {
      typeLabel = "特殊请求反馈";
    }
  }
  const parts = [];
  if (roleLabel && roleLabel !== "—") parts.push(roleLabel);
  if (typeLabel) parts.push(typeLabel);
  if (
    entry?.source === "quote" &&
    entry?.amount != null &&
    Number.isFinite(Number(entry.amount))
  ) {
    const equivalent = entry.amountUsd != null && entry.currency !== "USD"
      ? `（约 ${entry.amountUsd} USD）` : "";
    parts.push(`${Number(entry.amount)} ${entry.currency || "USD"}${equivalent}`);
  }
  return parts.join(" · ");
}

function ExecutionProgressCommunicationSection({
  campaignId,
  username,
  count,
  unreadCount = 0,
  expanded,
  onToggle,
}) {
  const [items, setItems] = React.useState(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [reloadKey, setReloadKey] = React.useState(0);
  /** 展开即视为已读：本地先清零，避免等下一次轮询才消失 */
  const [localUnread, setLocalUnread] = React.useState(Number(unreadCount) || 0);

  React.useEffect(() => {
    setLocalUnread(Number(unreadCount) || 0);
  }, [unreadCount, username]);

  const handleToggle = () => {
    const nextExpanded = !expanded;
    if (nextExpanded && localUnread > 0) {
      setLocalUnread(0);
      void fetch("/api/notifications/mark-read", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope: "campaign_influencer",
          campaignId,
          username,
        }),
      })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          window.dispatchEvent(
            new CustomEvent("maxin:influencer-read", {
              detail: { campaignId, username },
            })
          );
        })
        .catch((e) => {
          console.warn("[CommunicationSection] 标记已读失败:", e?.message || e);
          setLocalUnread(Number(unreadCount) || 0);
        });
    }
    onToggle();
  };

  React.useEffect(() => {
    if (!expanded || items || !campaignId || !username) return undefined;
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const url = `/api/campaigns/${encodeURIComponent(campaignId)}/execution-communication?username=${encodeURIComponent(username)}`;
    fetch(url, { credentials: "include", signal: controller.signal })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || `HTTP ${res.status}`);
        }
        if (!cancelled) setItems(Array.isArray(data.items) ? data.items : []);
      })
      .catch((err) => {
        if (cancelled || err?.name === "AbortError") return;
        setError(err?.message || "加载失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [expanded, items, reloadKey, campaignId, username]);

  const total = Array.isArray(items) ? items.length : count;
  const headline = expanded
    ? `收起沟通记录（${total}）`
    : `展开沟通记录（${total}）`;

  return (
    <div style={{ marginTop: 4 }}>
      <button
        type="button"
        onClick={handleToggle}
        style={{
          fontSize: 11,
          color: "#4F46E5",
          background: "none",
          border: "none",
          cursor: "pointer",
          padding: 0,
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
        }}
      >
        <span>{headline}</span>
        <UnreadCountBadge
          count={localUnread}
          size="small"
          title="新增未读沟通记录"
        />
      </button>
      {expanded ? (
        <div
          style={{
            marginTop: 8,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          {loading ? (
            <div style={{ fontSize: 11, color: "#9CA3AF" }}>加载沟通记录…</div>
          ) : error ? (
            <div style={{ fontSize: 11, color: "#B91C1C" }}>
              {error}
              <button
                type="button"
                onClick={() => {
                  setItems(null);
                  setError(null);
                  setReloadKey((prev) => prev + 1);
                }}
                style={{
                  marginLeft: 8,
                  border: "none",
                  background: "none",
                  color: "#4F46E5",
                  fontSize: 11,
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                重试
              </button>
            </div>
          ) : Array.isArray(items) && items.length === 0 ? (
            <div style={{ fontSize: 11, color: "#9CA3AF" }}>暂无沟通记录</div>
          ) : Array.isArray(items) ? (
            items.map((entry) => {
              const statusLabel =
                entry?.source === "special_request"
                  ? communicationSpecialStatusLabel(entry)
                  : entry?.automatic ? "Bin 自动还价" : "";
              const bodyText = entry?.text || null;
              const noteText =
                entry?.source === "special_request" ? entry?.note || null : null;
              const deliverableAttachment =
                entry?.source === "deliverable" ? entry?.attachment || null : null;
              const specialAttachments =
                entry?.source === "special_request"
                  ? Array.isArray(entry?.attachments)
                    ? entry.attachments
                    : []
                  : [];
              return (
                <div
                  key={entry.key}
                  style={{
                    fontSize: 11,
                    borderLeft: "2px solid #E5E7EB",
                    paddingLeft: 8,
                    color: "#4B5563",
                  }}
                >
                  <div
                    style={{
                      fontWeight: 600,
                      color: "#374151",
                      display: "flex",
                      flexWrap: "wrap",
                      gap: 6,
                      alignItems: "baseline",
                    }}
                  >
                    <span>{communicationEntryHeadline(entry)}</span>
                    {statusLabel ? (
                      <span
                        style={{
                          fontSize: 10,
                          padding: "1px 6px",
                          borderRadius: 999,
                          backgroundColor: "#EEF2FF",
                          color: "#3730A3",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {statusLabel}
                      </span>
                    ) : null}
                  </div>
                  {entry.at ? (
                    <div style={{ fontSize: 10, color: "#9CA3AF", marginTop: 2 }}>
                      {formatExecutionTimeBeijing(entry.at) || "—"}
                    </div>
                  ) : null}
                  {bodyText ? (
                    <div
                      style={{
                        marginTop: 2,
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {bodyText}
                    </div>
                  ) : null}
                  {entry.emailSummary ||
                  entry.emailReferences?.imageLinks?.length ? (
                    <div
                      style={{
                        marginTop: 4,
                        padding: "4px 6px",
                        borderRadius: 6,
                        background: "rgba(79,70,229,0.05)",
                      }}
                    >
                      {entry.emailSummary ? (
                        <>
                          <span style={{ fontWeight: 700, color: "#3730A3" }}>
                            邮件摘要
                          </span>
                          {entry.emailSummary.original ? (
                            <div style={{ marginTop: 2, color: "#374151" }}>
                              <span style={{ color: "#6B7280" }}>原文摘要：</span>
                              {entry.emailSummary.original}
                            </div>
                          ) : null}
                          {entry.emailSummary.zh ? (
                            <div
                              style={{
                                marginTop: 2,
                                color: "#6B7280",
                              }}
                            >
                              <span style={{ fontWeight: 600 }}>中文摘要：</span>
                              {entry.emailSummary.zh}
                            </div>
                          ) : null}
                        </>
                      ) : null}
                      {(entry.emailReferences?.imageLinks || []).length ? (
                        <div
                          style={{
                            marginTop: 2,
                            color: "#374151",
                            wordBreak: "break-word",
                          }}
                        >
                          <span style={{ color: "#6B7280" }}>图片：</span>
                          {(entry.emailReferences.imageLinks || []).map(
                            (link, linkIdx) => (
                              <a
                                key={`img-link-${linkIdx}`}
                                href={link}
                                target="_blank"
                                rel="noreferrer"
                                style={{
                                  marginLeft: linkIdx ? 8 : 0,
                                  color: "#4F46E5",
                                  wordBreak: "break-all",
                                }}
                              >
                                {link}
                              </a>
                            )
                          )}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {entry.emailReferences?.attachments?.length ? (
                    <div
                      style={{
                        marginTop: 4,
                        padding: "4px 6px",
                        borderRadius: 6,
                        background: "rgba(16,185,129,0.05)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 3,
                      }}
                    >
                      <span style={{ fontWeight: 700, color: "#047857" }}>
                        红人邮件附件
                      </span>
                      {(entry.emailReferences?.attachments || []).map(
                        (att, attIdx) => {
                          return (
                            <div
                              key={`mail-att-${attIdx}`}
                              style={{ marginTop: 2 }}
                            >
                              <InboundAttachmentCard attachment={att} />
                            </div>
                          );
                        }
                      )}
                    </div>
                  ) : null}
                  {noteText ? (
                    <div
                      style={{
                        marginTop: 2,
                        color: "#6B7280",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      执行摘要：{noteText}
                    </div>
                  ) : null}
                  {entry.link ? (
                    <div style={{ marginTop: 2, wordBreak: "break-all" }}>
                      <a
                        href={entry.link}
                        target="_blank"
                        rel="noreferrer"
                        style={{ color: "#4F46E5" }}
                      >
                        {entry.link}
                      </a>
                    </div>
                  ) : null}
                  {deliverableAttachment ? (
                    <div style={{ marginTop: 2 }}>
                      {deliverableAttachment.filename || "附件"}
                      {deliverableAttachment.inboundAttachmentId ? (
                        <>
                          {" "}
                          <a
                            href={inboundAttachmentPreviewUrl(
                              deliverableAttachment.inboundAttachmentId
                            )}
                            target="_blank"
                            rel="noreferrer"
                            style={{ color: "#4F46E5" }}
                          >
                            预览
                          </a>
                          {" "}
                          <a
                            href={inboundAttachmentDownloadUrl(
                              deliverableAttachment.inboundAttachmentId
                            )}
                            target="_blank"
                            rel="noreferrer"
                            style={{ color: "#4F46E5" }}
                          >
                            下载
                          </a>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  {specialAttachments.length ? (
                    <div style={{ marginTop: 2 }}>
                      附件：{specialAttachments.map((att) => att.fileName).join("、")}
                    </div>
                  ) : null}
                  {entry.deadline ? (
                    <div style={{ marginTop: 2 }}>
                      截止：{formatExecutionTimeBeijing(entry.deadline) || entry.deadline}
                    </div>
                  ) : null}
                  {entry.promoCode ? (
                    <div style={{ marginTop: 2 }}>投流码: {entry.promoCode}</div>
                  ) : null}
                </div>
              );
            })
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 执行进度卡片：分析类长文默认两行，可展开；展开后可选 Markdown（sanitize） */
function executionProgressCollapsibleText(raw) {
  if (raw == null || raw === "") return "—";
  const base =
    typeof raw === "string" ? raw : raw != null ? formatAnalysisSnippet(raw) : "—";
  if (base === "—") return "—";
  return sanitizeAnalysisMarkdownForDisplay(base);
}

function ExecutionProgressCollapsibleRow({
  label,
  text,
  expanded,
  onToggle,
  showExpandThreshold = 48,
  useMarkdown = false,
}) {
  const display = executionProgressCollapsibleText(text);
  const isDash = display === "—";
  const canToggle = !isDash && String(display).trim().length > showExpandThreshold;
  const showMd = Boolean(expanded && useMarkdown && !isDash);

  return (
    <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
      <span style={{ color: "#6B7280", minWidth: 86, flexShrink: 0 }}>{label}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        {showMd ? (
          <SafeMarkdown
            style={{
              fontSize: 12,
              color: "#374151",
              lineHeight: 1.65,
              wordBreak: "break-word",
            }}
          >
            {display}
          </SafeMarkdown>
        ) : (
          <div
            style={{
              wordBreak: "break-word",
              whiteSpace: "pre-wrap",
              fontSize: 12,
              color: "#374151",
              ...(expanded || isDash
                ? {}
                : {
                    display: "-webkit-box",
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: "vertical",
                    overflow: "hidden",
                  }),
            }}
          >
            {display}
          </div>
        )}
        {canToggle ? (
          <button
            type="button"
            onClick={() => onToggle(!expanded)}
            style={{
              marginTop: 2,
              fontSize: 11,
              color: "#4F46E5",
              background: "none",
              border: "none",
              cursor: "pointer",
              padding: 0,
            }}
          >
            {expanded ? "收起" : "展开全文"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** 同意报价：选择内容指引模式 */
function ApproveQuoteContentBriefModal({
  open,
  campaignId,
  influencerLabel,
  busy,
  chargePreview,
  onClose,
  onConfirm,
}) {
  const [mode, setMode] = React.useState(null);
  const [scriptLink, setScriptLink] = React.useState("");
  const [scriptNotes, setScriptNotes] = React.useState("");
  const [attachments, setAttachments] = React.useState([]);
  const [uploading, setUploading] = React.useState(false);
  const briefFileInputRef = React.useRef(null);

  React.useEffect(() => {
    if (!open) {
      setMode(null);
      setScriptLink("");
      setScriptNotes("");
      setAttachments([]);
      setUploading(false);
    }
  }, [open]);

  if (!open) return null;

  const canSubmit =
    mode === "free_creative" ||
    (mode === "reference_script" &&
      (attachments.length > 0 || /^https:\/\/.+/i.test(scriptLink.trim())));

  /** 上传脚本 / 资料附件：白名单与体积限制和聊天框完全一致。 */
  const handlePickBriefFiles = async (e) => {
    const files = snapshotPickedFiles(e.target.files);
    e.target.value = "";
    if (!files.length) return;
    if (!campaignId) {
      window.alert("缺少 Campaign 信息，暂时无法上传附件。");
      return;
    }
    const { accepted, rejected } = pickAcceptableAttachments(
      files,
      attachments,
      MAX_CHAT_ATTACHMENTS
    );
    if (rejected.length) window.alert(rejected.join("\n"));
    if (!accepted.length) return;

    setUploading(true);
    try {
      for (const file of accepted) {
        const meta = await uploadCampaignExecutionAttachment(campaignId, file);
        setAttachments((prev) =>
          [...prev, meta].slice(0, MAX_CHAT_ATTACHMENTS)
        );
      }
    } catch (err) {
      window.alert(err?.message || String(err));
    } finally {
      setUploading(false);
    }
  };

  const handleSubmit = () => {
    if (!mode) {
      window.alert("请选择内容指引方式");
      return;
    }
    if (uploading) {
      window.alert("附件还在上传中，请稍候再提交");
      return;
    }
    const link = scriptLink.trim();
    if (mode === "reference_script") {
      if (!link && !attachments.length) {
        window.alert("请填写脚本链接，或上传脚本附件（两者至少一个）");
        return;
      }
      if (link && !/^https:\/\/.+/i.test(link)) {
        window.alert("脚本链接须以 https:// 开头");
        return;
      }
    }
    onConfirm({
      contentBriefMode: mode,
      scriptLink: mode === "reference_script" && link ? link : undefined,
      scriptNotes: scriptNotes.trim() || undefined,
      attachments:
        mode === "reference_script" && attachments.length
          ? attachments.map((att) => ({
              fileName: att.name,
              storageKey: att.storageKey,
              contentType: att.contentType,
              sizeBytes: att.sizeBytes,
            }))
          : undefined,
    });
  };

  const optionStyle = (selected) => ({
    display: "block",
    width: "100%",
    textAlign: "left",
    padding: "12px 14px",
    borderRadius: 10,
    border: selected ? "1px solid #4F46E5" : "1px solid #E5E7EB",
    background: selected ? "#EEF2FF" : "#FFFFFF",
    cursor: "pointer",
    boxSizing: "border-box",
  });

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10000,
        background: "rgba(255, 255, 255, 0.65)",
        backdropFilter: "blur(12px)",
        WebkitBackdropFilter: "blur(12px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        boxSizing: "border-box",
      }}
      onClick={() => !busy && onClose()}
    >
      <div
        role="dialog"
        aria-labelledby="approve-brief-modal-title"
        style={{
          width: "100%",
          maxWidth: 440,
          background: "#FFFFFF",
          border: "1px solid #E5E7EB",
          borderRadius: 14,
          padding: "24px 22px",
          boxShadow:
            "0 0 0 1px rgba(15, 23, 42, 0.04), 0 12px 40px rgba(15, 23, 42, 0.08)",
          boxSizing: "border-box",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          id="approve-brief-modal-title"
          style={{
            color: "#111827",
            fontSize: 17,
            fontWeight: 600,
            marginBottom: 4,
            letterSpacing: "-0.02em",
          }}
        >
          确认合作 · 内容指引
        </div>
        <div style={{ color: "#6B7280", fontSize: 13, marginBottom: 16, lineHeight: 1.5 }}>
          {influencerLabel ? `为 ${influencerLabel} ` : ""}
          选择如何向红人说明创作要求，确认后将扣款并通知红人。
        </div>
        {chargePreview &&
        Number.isFinite(Number(chargePreview.chargeAmount)) &&
        Number(chargePreview.chargeAmount) > 0 ? (
          <div
            style={{
              fontSize: 12,
              color: "#374151",
              background: "#F9FAFB",
              border: "1px solid #E5E7EB",
              borderRadius: 8,
              padding: "8px 10px",
              marginBottom: 14,
              lineHeight: 1.5,
            }}
          >
            本次扣款 {formatUsdAmount(chargePreview.chargeAmount)}
            {Number.isFinite(Number(chargePreview.currentBalance))
              ? ` · 当前余额 ${formatUsdAmount(chargePreview.currentBalance)}`
              : null}
          </div>
        ) : null}

        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
          <button
            type="button"
            disabled={busy}
            onClick={() => setMode("reference_script")}
            style={optionStyle(mode === "reference_script")}
          >
            <div style={{ fontSize: 14, fontWeight: 600, color: "#111827", marginBottom: 4 }}>
              A · 严格参考脚本（链接或附件）
            </div>
            <div style={{ fontSize: 12, color: "#6B7280", lineHeight: 1.45 }}>
              向红人同步脚本链接或脚本附件（至少提供一项）；备注选填。
            </div>
          </button>
          {mode === "reference_script" ? (
            <>
              <input
                type="url"
                placeholder="脚本链接 https://...（选填，与附件至少一项）"
                value={scriptLink}
                onChange={(e) => setScriptLink(e.target.value)}
                disabled={busy}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  fontSize: 13,
                  borderRadius: 8,
                  border: "1px solid #D1D5DB",
                  boxSizing: "border-box",
                }}
              />
              <input
                ref={briefFileInputRef}
                type="file"
                multiple
                accept={CHAT_UPLOAD_ACCEPT}
                style={{ display: "none" }}
                onChange={handlePickBriefFiles}
              />
              <button
                type="button"
                disabled={busy || uploading}
                onClick={() => briefFileInputRef.current?.click()}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  fontSize: 13,
                  borderRadius: 8,
                  border: "1px dashed #C7D2FE",
                  background: "#F5F7FF",
                  color: "#4338CA",
                  cursor: busy || uploading ? "not-allowed" : "pointer",
                }}
              >
                {uploading
                  ? "附件上传中…"
                  : `上传脚本附件（选填，已选 ${attachments.length}/${MAX_CHAT_ATTACHMENTS}）`}
              </button>
              <div style={{ fontSize: 11, color: "#9CA3AF", lineHeight: 1.45 }}>
                {CHAT_UPLOAD_FRIENDLY_LABEL}，单个文件≤25MB、单封合计≤25MB，
                最多 {MAX_CHAT_ATTACHMENTS} 个；确认后随邮件发给红人。
              </div>
              {attachments.length > 0 ? (
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 8,
                    marginTop: 2,
                  }}
                >
                  {attachments.map((att, idx) => (
                    <ChatAttachmentCard
                      key={`${att.storageKey}-${idx}`}
                      attachment={att}
                      variant="composer"
                      onRemove={() =>
                        setAttachments((prev) =>
                          prev.filter((_, i) => i !== idx)
                        )
                      }
                    />
                  ))}
                </div>
              ) : null}
            </>
          ) : null}

          <button
            type="button"
            disabled={busy}
            onClick={() => setMode("free_creative")}
            style={optionStyle(mode === "free_creative")}
          >
            <div style={{ fontSize: 14, fontWeight: 600, color: "#111827", marginBottom: 4 }}>
              B · 红人基于产品卖点自由发挥
            </div>
            <div style={{ fontSize: 12, color: "#6B7280", lineHeight: 1.45 }}>
              告知红人按产品卖点与个人风格创作；备注选填。
            </div>
          </button>
        </div>

        <label style={{ display: "block", fontSize: 12, color: "#6B7280", marginBottom: 6 }}>
          备注（选填）
        </label>
        <textarea
          value={scriptNotes}
          onChange={(e) => setScriptNotes(e.target.value.slice(0, 2000))}
          disabled={busy}
          placeholder="品牌补充说明，如必须展示的功能点"
          rows={3}
          style={{
            width: "100%",
            padding: "8px 10px",
            fontSize: 13,
            borderRadius: 8,
            border: "1px solid #D1D5DB",
            resize: "vertical",
            boxSizing: "border-box",
            marginBottom: 18,
          }}
        />

        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            style={{
              flex: 1,
              padding: "10px 12px",
              borderRadius: 10,
              border: "1px solid #E5E7EB",
              background: "#FFFFFF",
              color: "#374151",
              fontSize: 14,
              fontWeight: 500,
              cursor: busy ? "not-allowed" : "pointer",
            }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy || !canSubmit}
            onClick={handleSubmit}
            style={{
              flex: 1,
              padding: "10px 12px",
              borderRadius: 10,
              border: "1px solid #10B981",
              background: busy || !canSubmit ? "#D1FAE5" : "#ECFDF5",
              color: "#047857",
              fontSize: 14,
              fontWeight: 600,
              cursor: busy || !canSubmit ? "not-allowed" : "pointer",
            }}
          >
            {busy ? "处理中…" : "确认同意"}
          </button>
        </div>
      </div>
    </div>
  );
}

function confirmBudgetOverride(confirmation, action) {
  if (!confirmation) return true;
  const { amount, ceiling, currency } = confirmation;
  const detail = ceiling == null ? "当前预算上限无法核实"
    : currency === "USD" ? `单人预算上限为 $${ceiling}，超出 $${Number((amount - ceiling).toFixed(4))}`
    : `单人预算上限为 $${ceiling}，请核对外币折算金额`;
  return window.confirm(`本次${action}金额为 ${currency} ${amount}，${detail}。\n仅对本红人本轮有效，不修改 Campaign 预算。确认${action}吗？`);
}

function counterQuoteTimeAgo(at) {
  const minutes = Math.floor((Date.now() - Date.parse(at)) / 60000);
  if (!Number.isFinite(minutes)) return "此前";
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

/** 执行进度 Tab 下单条红人卡片（按阶段展示字段） */
function ExecutionProgressRow({
  campaignId,
  stageKey,
  item,
  needSample,
  unreadCount = 0,
  busy,
  patchExecution,
  precheckApproveQuote,
  executionUsernameSet,
  highlightUsername,
  commentAnalysis = null,
}) {
  const [scriptContentExpanded, setScriptContentExpanded] = React.useState(false);
  const [communicationExpanded, setCommunicationExpanded] = React.useState(false);
  const [contactProfileExpanded, setContactProfileExpanded] = React.useState(false);
  const [contactReasonExpanded, setContactReasonExpanded] = React.useState(true);
  const [pendingReasonExpanded, setPendingReasonExpanded] = React.useState(true);
  const [commentAnalysisExpanded, setCommentAnalysisExpanded] = React.useState(true);
  const [counterAmount, setCounterAmount] = React.useState("");
  const [counterCurrency, setCounterCurrency] = React.useState("USD");
  const [counterReason, setCounterReason] = React.useState("");
  const [counterSubmitted, setCounterSubmitted] = React.useState(false);
  const [approveBriefOpen, setApproveBriefOpen] = React.useState(false);
  const [approvePrechecking, setApprovePrechecking] = React.useState(false);
  const [approveChargePreview, setApproveChargePreview] = React.useState(null);
  const username = item.id || "";

  React.useEffect(() => {
    setCounterCurrency((item.currency || "USD").toString().toUpperCase().slice(0, 8) || "USD");
  }, [item.id, item.currency]);

  React.useEffect(() => {
    setCounterSubmitted(false);
  }, [item.id]);
  const platform = resolveInfluencerPlatform(item);
  const profileUrl = buildInfluencerProfileUrl(item);

  const rawQuoteOptions = Array.isArray(item.quoteOptions)
    ? item.quoteOptions.filter(
        (option) =>
          option &&
          option.amountUsd != null &&
          Number.isFinite(Number(option.amountUsd))
      )
    : [];
  const fallbackQuoteAmount =
    item.flatFeeUsd ?? item.flat_fee ?? item.flatFeeUSD ?? null;
  const quoteOptions =
    rawQuoteOptions.length > 0
      ? rawQuoteOptions
      : fallbackQuoteAmount != null && Number.isFinite(Number(fallbackQuoteAmount))
        ? [
            {
              optionId:
                item.selectedQuoteOptionId || "legacy-option-01",
              optionLabel: "方案1",
              amountUsd: Number(fallbackQuoteAmount),
              currency: item.currency || "USD",
              commissionPercent: item.commissionPercent ?? null,
              deliverables: item.latestDeliverables || null,
            },
          ]
        : [];
  const selectedQuoteOptionId =
    item.selectedQuoteOptionId ||
    item.selectedQuoteOption?.optionId ||
    (quoteOptions.length === 1 ? quoteOptions[0].optionId : null);
  const quoteSelectionRequired =
    item.stage === "quote_submitted" && quoteOptions.length > 1;
  const canSubmitApprovedQuote =
    !quoteSelectionRequired || Boolean(selectedQuoteOptionId);

  const handleAgreeClick = React.useCallback(async () => {
    if (typeof precheckApproveQuote !== "function") return;
    if (!canSubmitApprovedQuote) {
      window.alert("请先选择一个报价方案");
      return;
    }
    setApprovePrechecking(true);
    try {
      const result = await precheckApproveQuote(
        username,
        selectedQuoteOptionId || null
      );
      if (!result?.ok) {
        window.alert(result?.error || "无法同意该报价");
        return;
      }
      if (!confirmBudgetOverride(result.budgetConfirmation, "同意合作")) return;
      setApproveChargePreview({
        budgetConfirmation: result.budgetConfirmation,
        chargeAmount: result.chargeAmount,
        currentBalance: result.currentBalance,
      });
      setApproveBriefOpen(true);
    } finally {
      setApprovePrechecking(false);
    }
  }, [
    canSubmitApprovedQuote,
    precheckApproveQuote,
    selectedQuoteOptionId,
    username,
  ]);

  const recommendReasonRaw =
    item.analysisSummary ||
    item.reason ||
    item.analysis_summary ||
    item.match_analysis_summary ||
    "";
  const recommendReason =
    typeof recommendReasonRaw === "string"
      ? recommendReasonRaw
      : recommendReasonRaw != null
      ? formatAnalysisSnippet(recommendReasonRaw)
      : "";
  const matchObj =
    item.matchAnalysis && typeof item.matchAnalysis === "object"
      ? item.matchAnalysis
      : null;
  const profileAnalysis =
    (matchObj && matchObj.analysis) ||
    item.analysis ||
    item.profile_analysis ||
    "";

  const isHighlighted = highlightUsername && username === highlightUsername;
  const cardStyle = {
    padding: "10px 12px",
    borderRadius: 10,
    backgroundColor: "#FFFFFF",
    border: isHighlighted ? "2px solid #4F46E5" : "1px solid #E5E7EB",
    borderLeft:
      isHighlighted
        ? "3px solid #4F46E5"
        : platform === "Instagram"
        ? "3px solid #E1306C"
        : platform === "YouTube"
          ? "3px solid #FF0000"
          : platform === "X"
            ? "3px solid #1D9BF0"
            : "3px solid #111827",
    boxShadow: isHighlighted ? "0 0 0 3px rgba(79, 70, 229, 0.2)" : "none",
    opacity:
      item.stage === "pending_script" || item.stage === "pending_video" ? 0.72 : 1,
    fontSize: 12,
    color: "#374151",
    display: "flex",
    flexDirection: "column",
    gap: 6,
  };
  const rowDomId = username ? `execution-row-${username}` : undefined;

  const usernameLink = (
    <a
      href={profileUrl}
      target="_blank"
      rel="noreferrer"
      style={{ fontWeight: 600, color: "#4F46E5", textDecoration: "none" }}
    >
      @{username}
    </a>
  );

  if (stageKey === "analyzed") {
    const inExecution = executionUsernameSet && executionUsernameSet.has(username);
    const rec = matchObj && typeof matchObj.isRecommended === "boolean" ? matchObj.isRecommended : null;
    const profileBlock = profileAnalysis && String(profileAnalysis).trim() !== "" ? profileAnalysis : "—";

    return (
      <div id={rowDomId} style={cardStyle}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {usernameLink}
            <ExecutionProgressPlatformBadge platform={platform} />
            <ExecutionProgressSourceLabel source={item.source} />
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, justifyContent: "flex-end" }}>
            {inExecution ? (
              <span
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 999,
                  backgroundColor: "#EEF2FF",
                  color: "#3730A3",
                  whiteSpace: "nowrap",
                }}
              >
                已进入执行
              </span>
            ) : null}
            {!item.shouldContact ? (
              <span
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 999,
                  backgroundColor: "#F3F4F6",
                  color: "#4B5563",
                  whiteSpace: "nowrap",
                }}
              >
                不建议联系
              </span>
            ) : null}
            {item.excluded ? (
              <span
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 999,
                  backgroundColor: "#FEE2E2",
                  color: "#B91C1C",
                  whiteSpace: "nowrap",
                }}
              >
                禁止联系
              </span>
            ) : null}
            {rec === true ? (
              <span
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 999,
                  backgroundColor: "#D1FAE5",
                  color: "#047857",
                  whiteSpace: "nowrap",
                }}
              >
                推荐
              </span>
            ) : null}
            {rec === false ? (
              <span
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 999,
                  backgroundColor: "#FEF3C7",
                  color: "#B45309",
                  whiteSpace: "nowrap",
                }}
              >
                不推荐
              </span>
            ) : null}
          </div>
        </div>

        {item.analyzedAt ? (
          <div style={{ fontSize: 11, color: "#6B7280" }}>
            分析时间{" "}
            {new Date(item.analyzedAt).toLocaleString("zh-CN", {
              timeZone: BEIJING_TIME_ZONE,
              year: "numeric",
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </div>
        ) : null}

        <ExecutionProgressMetricsLine item={item} />

        {item.matchScore != null && Number.isFinite(Number(item.matchScore)) ? (
          <div style={{ fontSize: 11, color: "#6B7280" }}>匹配分 {Number(item.matchScore)}</div>
        ) : null}

        <ExecutionProgressCollapsibleRow
          label="画像分析"
          text={profileBlock}
          expanded={contactProfileExpanded}
          onToggle={setContactProfileExpanded}
          useMarkdown
        />
        <ExecutionProgressCollapsibleRow
          label="推荐理由"
          text={recommendReason || "—"}
          expanded={contactReasonExpanded}
          onToggle={setContactReasonExpanded}
          useMarkdown
        />
      </div>
    );
  }

  const shippingRaw =
    item.executionShippingInfo ||
    item.shippingAddress ||
    item.shipping_info ||
    {};
  const shipping =
    typeof shippingRaw === "object" && shippingRaw !== null
      ? shippingRaw
      : {};

  const flatUsd = resolveLatestInfluencerQuote({
    quoteNegotiation: item.quoteNegotiation,
    fallbackAmount:
      item.flatFeeUsd ?? item.flat_fee ?? item.flatFeeUSD ?? item.campaignAgentDecision?.flatFeeUSD,
    fallbackCurrency: item.currency,
  })?.amount ?? null;
  const viewsNumForEcpm = avgViewsFromSnapshot(item);
  const medianViewsNumForEcpm = medianViewsFromSnapshot(item);

  const quoteNegotiation = Array.isArray(item.quoteNegotiation)
    ? item.quoteNegotiation
    : [];
  const latestQuote = quoteNegotiation[quoteNegotiation.length - 1];
  const manualPending = latestQuote?.role === "advertiser" && latestQuote?.type === "counter";
  const waitingForInfluencerReply = manualPending || item.budgetReview?.status === "counter";
  const canApproveReject = item.stage === "quote_submitted" && !needsCountryReview(item);
  const canReopenRejected = item.stage === "quote_rejected";

  const renderQuoteOptionsTable = () => {
    if (!quoteOptions.length) return null;
    return (
      <div
        style={{
          marginTop: 4,
          overflowX: "auto",
          border: "1px solid #E5E7EB",
          borderRadius: 8,
        }}
      >
        <table
          style={{
            width: "100%",
            minWidth: 1040,
            borderCollapse: "collapse",
            fontSize: 11,
          }}
        >
          <thead>
            <tr style={{ backgroundColor: "#F9FAFB", color: "#6B7280" }}>
              {[
                "选择",
                "方案",
                "固定费 (美元)",
                "佣金(%)",
                "交付结果",
                "eCPM: 平均数（美元/千次播放）",
                "eCPM: 中位数（美元/千次播放）",
              ].map((label) => (
                <th
                  key={label}
                  style={{
                    padding: "7px 8px",
                    borderBottom: "1px solid #E5E7EB",
                    textAlign: "left",
                    whiteSpace: "nowrap",
                    fontWeight: 600,
                  }}
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {quoteOptions.map((option, index) => {
              const selected =
                selectedQuoteOptionId === option.optionId;
              const optionDeliverables = option.deliverables
                ? formatDeliverablesSummary(option.deliverables)
                : "—";
              return (
                <tr
                  key={option.optionId || `${index}`}
                  style={{
                    backgroundColor: selected ? "#F5F3FF" : "#FFFFFF",
                  }}
                >
                  <td
                    style={{
                      padding: "7px 8px",
                      borderBottom: "1px solid #F3F4F6",
                      width: 42,
                    }}
                  >
                    <input
                      type="radio"
                      name={`quote-option-${campaignId}-${username}`}
                      checked={selected}
                      disabled={busy || !canApproveReject}
                      onChange={() => {
                        if (!canApproveReject || busy || selected) return;
                        patchExecution("selectQuoteOption", username, {
                          quoteOptionId: option.optionId,
                        });
                      }}
                      aria-label={`选择方案 ${index + 1}`}
                    />
                  </td>
                  <td
                    style={{
                      padding: "7px 8px",
                      borderBottom: "1px solid #F3F4F6",
                      fontWeight: 600,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {index + 1}
                  </td>
                  <td
                    style={{
                      padding: "7px 8px",
                      borderBottom: "1px solid #F3F4F6",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {Number(option.amountUsd)}
                  </td>
                  <td
                    style={{
                      padding: "7px 8px",
                      borderBottom: "1px solid #F3F4F6",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {option.commissionPercent != null &&
                    Number.isFinite(Number(option.commissionPercent))
                      ? String(Number(option.commissionPercent))
                      : "—"}
                  </td>
                  <td
                    style={{
                      padding: "7px 8px",
                      borderBottom: "1px solid #F3F4F6",
                      minWidth: 210,
                      lineHeight: 1.45,
                    }}
                  >
                    {optionDeliverables}
                  </td>
                  <td
                    style={{
                      padding: "7px 8px",
                      borderBottom: "1px solid #F3F4F6",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {formatEcpmValue(option.amountUsd, viewsNumForEcpm)}
                  </td>
                  <td
                    style={{
                      padding: "7px 8px",
                      borderBottom: "1px solid #F3F4F6",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {formatEcpmValue(option.amountUsd, medianViewsNumForEcpm)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  let draftLink = item.draftLink || item.videoDraftLink;
  const vd = item.executionVideoDraft;
  if (!draftLink && Array.isArray(vd) && vd.length) {
    const last = vd[vd.length - 1];
    draftLink = last?.draftLink || last?.link || last?.url;
  }
  if (!draftLink && vd && typeof vd === "object" && !Array.isArray(vd)) {
    draftLink = vd.draftLink || vd.link || vd.url;
  }

  const deliverablesTimeline = Array.isArray(item.deliverablesTimeline)
    ? item.deliverablesTimeline
    : [];
  const lastSubmittedEntry = [...deliverablesTimeline]
    .reverse()
    .find((e) => e?.role === "influencer" && e?.type === "submitted");
  const latestScriptEntry = [...deliverablesTimeline]
    .reverse()
    .find(
      (e) =>
        e?.kind === "script" &&
        e?.role === "influencer" &&
        e?.type === "submitted"
    );
  const latestVideoEntry = [...deliverablesTimeline]
    .reverse()
    .find(
      (e) =>
        e?.kind === "video_draft" &&
        e?.role === "influencer" &&
        e?.type === "submitted"
    );
  const latestFeedbackEntry = [...deliverablesTimeline]
    .reverse()
    .find((e) => e?.role === "advertiser" && e?.type === "feedback");
  const isScriptBucket =
    item.stage === "pending_script" || item.stage === "script_review";
  const isVideoBucket =
    item.stage === "video_review" || item.stage === "pending_video";
  const draftReviewable =
    item.stage === "script_review" || item.stage === "video_review";
  const draftWaiting =
    item.stage === "pending_script" || item.stage === "pending_video";
  const rejectedPendingDraft =
    draftReviewable &&
    latestFeedbackEntry &&
    (!lastSubmittedEntry ||
      String(latestFeedbackEntry.at || "") >= String(lastSubmittedEntry.at || ""));
  const latestScript =
    latestScriptEntry ||
    null;

  const renderDeliverableRef = (entry) => {
    if (!entry) return "—";
    const previewHref = entry.attachment?.inboundAttachmentId
      ? inboundAttachmentPreviewUrl(entry.attachment.inboundAttachmentId)
      : null;
    const downloadHref = entry.attachment?.inboundAttachmentId
      ? inboundAttachmentDownloadUrl(entry.attachment.inboundAttachmentId)
      : null;
    if (entry.attachment) {
      return (
        <span>
          {entry.attachment.filename || "附件"}
          {previewHref ? (
            <>
              {" "}
              <a
                href={previewHref}
                target="_blank"
                rel="noreferrer"
                style={{ color: "#4F46E5" }}
              >
                预览
              </a>
            </>
          ) : null}
          {downloadHref ? (
            <>
              {" "}
              <a
                href={downloadHref}
                target="_blank"
                rel="noreferrer"
                style={{ color: "#4F46E5" }}
              >
                下载
              </a>
            </>
          ) : null}
        </span>
      );
    }
    if (entry.link) {
      return (
        <a
          href={entry.link}
          target="_blank"
          rel="noreferrer"
          style={{ color: "#4F46E5", wordBreak: "break-all" }}
        >
          {entry.link}
        </a>
      );
    }
    if (entry.content) {
      return <span>正文脚本（见下方）</span>;
    }
    return "—";
  };

  const labelRow = (k, v) => (
    <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
      <span style={{ color: "#6B7280", minWidth: 86, flexShrink: 0 }}>{k}</span>
      <span style={{ flex: 1, wordBreak: "break-word" }}>{v ?? "—"}</span>
    </div>
  );

  return (
    <div id={rowDomId} style={cardStyle}>
      <ApproveQuoteContentBriefModal
        open={approveBriefOpen}
        campaignId={campaignId}
        influencerLabel={username ? `@${String(username).replace(/^@/, "")}` : ""}
        busy={busy}
        chargePreview={approveChargePreview}
        onClose={() => {
          setApproveBriefOpen(false);
          setApproveChargePreview(null);
        }}
        onConfirm={async (briefPayload) => {
          const result = await patchExecution("approveQuote", username, {
            ...briefPayload,
            budgetConfirmation: approveChargePreview?.budgetConfirmation,
            source: "advertiser_portal",
            quoteOptionId: selectedQuoteOptionId || null,
          });
          if (result?.ok) {
            setApproveBriefOpen(false);
            setApproveChargePreview(null);
          }
        }}
      />
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {usernameLink}
          <ExecutionProgressPlatformBadge platform={platform} />
          <ExecutionProgressSourceLabel source={item.source} />
        </div>
        {item.budgetReview?.overBudget && (
          <span style={{ fontSize: 12, color: "#B45309" }}>
            超预算{item.budgetReview.ceiling != null ? ` · 上限 $${item.budgetReview.ceiling}` : ""}
            {{ counter: " · 等待红人回复", closed: " · 本次合作结束", estimate: " · 尚未联系" }[item.budgetReview.status]}
          </span>
        )}
        {item.budgetReview?.status === "unverified" && <span>无法核验中位播放量 eCPM</span>}
        {item.stage === "quote_rejected" && (
          <span
            style={{
              fontSize: 11,
              padding: "2px 8px",
              borderRadius: 999,
              backgroundColor: "#FEE2E2",
              color: "#B91C1C",
              whiteSpace: "nowrap",
            }}
          >
            已拒绝报价
          </span>
        )}
      </div>

      {stageKey === "contacted" && item.executionCreatedAt && (
        <div style={{ fontSize: 11, color: "#6B7280" }}>
          进入执行{" "}
          {new Date(item.executionCreatedAt).toLocaleString("zh-CN", {
            timeZone: BEIJING_TIME_ZONE,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </div>
      )}

      {stageKey === "pendingPrice" ? (
        <ExecutionProgressLastReplyTime at={item.lastInboundReplyAt} />
      ) : null}

      <ExecutionProgressMetricsLine
        item={item}
        commentAnalysis={commentAnalysis}
        showCommentMetrics={stageKey === "pendingPrice"}
      />

      {stageKey === "contacted" && (
        <>
          {item.campaignAgentDecision?.quoteAdmissionBlocked ? (
            <div
              style={{
                fontSize: 11,
                color: "#B45309",
                backgroundColor: "#FFFBEB",
                border: "1px solid #FDE68A",
                borderRadius: 8,
                padding: "6px 8px",
              }}
            >
              价格尚未与红人确认（固定费 / 佣金），系统正在继续跟进，暂不进入待审核价格。
            </div>
          ) : null}
          <ExecutionProgressCollapsibleRow
            label="画像分析"
            text={profileAnalysis}
            expanded={contactProfileExpanded}
            onToggle={setContactProfileExpanded}
            useMarkdown
          />
          <ExecutionProgressCollapsibleRow
            label="推荐理由"
            text={recommendReason || "—"}
            expanded={contactReasonExpanded}
            onToggle={setContactReasonExpanded}
            useMarkdown
          />
        </>
      )}

      {stageKey === "pendingPrice" && (
        <>
          <ExecutionProgressCollapsibleRow
            label="画像分析"
            text={profileAnalysis}
            expanded={contactProfileExpanded}
            onToggle={setContactProfileExpanded}
            useMarkdown
          />
          <ExecutionProgressCollapsibleRow
            label="推荐理由"
            text={recommendReason || "—"}
            expanded={pendingReasonExpanded}
            onToggle={setPendingReasonExpanded}
            useMarkdown
          />
          {commentAnalysis?.analysisSummary ? (
            <ExecutionProgressCollapsibleRow
              label="评论数据分析"
              text={commentAnalysis.analysisSummary}
              expanded={commentAnalysisExpanded}
              onToggle={setCommentAnalysisExpanded}
              useMarkdown
            />
          ) : null}
          {renderQuoteOptionsTable()}
          {canApproveReject &&
          (flatUsd == null || flatUsd === "") &&
          item.outreachEmail?.pricingMode !== "commission_only" ? (
            <div style={{ fontSize: 11, color: "#B45309" }}>
              固定费与佣金尚未与红人确认，暂不可同意；请先与红人确认价格。
            </div>
          ) : null}
          {item.quoteOrigin === "commerce_profile_estimate" && item.systemQuote?.deliveryNote ? (
            <div
              style={{
                padding: 8,
                border: "1px solid #F59E0B",
                backgroundColor: "#FFFBEB",
                color: "#92400E",
                fontSize: 11,
                whiteSpace: "pre-wrap",
              }}
            >
              {item.systemQuote.deliveryNote}
            </div>
          ) : null}
          {item.stage === "pending_creator_confirmation" ? (
            <div style={{ fontSize: 11, color: "#6B7280" }}>
              品牌已同意并扣款，等待红人确认本次合作和价格。
            </div>
          ) : null}
          {canApproveReject && quoteOptions.length > 1 && !selectedQuoteOptionId ? (
            <div style={{ fontSize: 11, color: "#B45309" }}>
              请先选择一个报价方案，再还价或同意合作。
            </div>
          ) : null}

          {canApproveReject && (
            <div
              style={{
                marginTop: 8,
                padding: 8,
                backgroundColor: "#F9FAFB",
                borderRadius: 8,
                border: "1px solid #E5E7EB",
              }}
            >
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  marginBottom: 6,
                  color: "#6B7280",
                }}
              >
                广告主还价
              </div>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 6,
                  alignItems: "center",
                }}
              >
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="金额"
                  value={counterAmount}
                  onChange={(e) => setCounterAmount(e.target.value)}
                  style={{
                    width: 100,
                    padding: "4px 8px",
                    fontSize: 12,
                    borderRadius: 6,
                    border: "1px solid #D1D5DB",
                  }}
                />
                <input
                  type="text"
                  placeholder="币种"
                  value={counterCurrency}
                  onChange={(e) =>
                    setCounterCurrency(e.target.value.toUpperCase().slice(0, 8))
                  }
                  style={{
                    width: 72,
                    padding: "4px 8px",
                    fontSize: 12,
                    borderRadius: 6,
                    border: "1px solid #D1D5DB",
                  }}
                />
                <input
                  type="text"
                  placeholder="原因（可选）"
                  value={counterReason}
                  onChange={(e) => setCounterReason(e.target.value.slice(0, 2000))}
                  style={{
                    flex: 1,
                    minWidth: 140,
                    padding: "4px 8px",
                    fontSize: 12,
                    borderRadius: 6,
                    border: "1px solid #D1D5DB",
                  }}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    const amt = Number(counterAmount);
                    if (!Number.isFinite(amt) || amt <= 0) {
                      window.alert("请输入有效正数金额");
                      return;
                    }
                    const currency = counterCurrency.trim() || "USD";
                    if (quoteSelectionRequired && !selectedQuoteOptionId) {
                      window.alert("请先选择本次还价对应的方案");
                      return;
                    }
                    if (waitingForInfluencerReply) {
                      const offered = item.budgetReview?.offeredAmount ?? item.budgetReview?.ceiling;
                      const previous = manualPending
                        ? `${counterQuoteTimeAgo(latestQuote.at)}，你已还价 ${latestQuote.currency || "USD"} ${latestQuote.amount}`
                        : offered === 0 ? "Bin 已提出产品置换" : `Bin 已还价 USD ${offered}`;
                      if (!window.confirm(`${previous}，红人暂未回复。\n本次还价为 ${currency} ${amt}，确认继续还价吗？`)) return;
                    }
                    setCounterSubmitted(false);
                    const result = await patchExecution("submitQuote", username, {
                      amount: amt,
                      currency,
                      quoteOptionId: selectedQuoteOptionId,
                      expectedQuoteCount: quoteNegotiation.length,
                      reason: counterReason.trim() || undefined,
                    });
                    if (!result?.ok) return;
                    setCounterAmount("");
                    setCounterReason("");
                    setCounterSubmitted(true);
                    setCommunicationExpanded(true);
                  }}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 8,
                    border: "1px solid #4F46E5",
                    backgroundColor: "#EEF2FF",
                    color: "#3730A3",
                    fontSize: 12,
                    cursor: busy ? "not-allowed" : "pointer",
                  }}
                >
                  {busy ? "提交中…" : waitingForInfluencerReply ? "再次还价" : "提交还价"}
                </button>
              </div>
              {counterSubmitted && (
                <div style={{ marginTop: 6, fontSize: 11, color: "#047857", fontWeight: 600 }}>
                  已提交
                </div>
              )}
            </div>
          )}

          <div style={{ display: "flex", gap: 8, marginTop: 4, flexWrap: "wrap" }}>
            {canApproveReject && (
              <>
                <button
                  type="button"
                  disabled={busy || approvePrechecking || !canSubmitApprovedQuote}
                  onClick={handleAgreeClick}
                  style={{
                    padding: "4px 12px",
                    borderRadius: 8,
                    border: "1px solid #10B981",
                    backgroundColor: "#ECFDF5",
                    color: "#047857",
                    cursor:
                      busy || approvePrechecking || !canSubmitApprovedQuote
                        ? "not-allowed"
                        : "pointer",
                  }}
                >
                  {approvePrechecking
                    ? "校验中…"
                    : busy
                      ? "处理中…"
                      : !canSubmitApprovedQuote
                        ? "请先选择方案"
                        : "同意"}
                </button>
                <button
                  type="button"
                  disabled={busy || approvePrechecking}
                  onClick={() => patchExecution("rejectQuote", username)}
                  style={{
                    padding: "4px 12px",
                    borderRadius: 8,
                    border: "1px solid #F87171",
                    backgroundColor: "#FEF2F2",
                    color: "#B91C1C",
                    cursor: busy ? "not-allowed" : "pointer",
                  }}
                >
                  拒绝
                </button>
              </>
            )}
            {canReopenRejected && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const r = window.prompt("撤销拒绝的原因（必填，最多 2000 字）");
                  if (r == null) return;
                  const t = r.trim();
                  if (!t) {
                    window.alert("请填写撤销原因");
                    return;
                  }
                  patchExecution("reopenQuote", username, {
                    reopenReason: t.slice(0, 2000),
                  });
                }}
                style={{
                  padding: "4px 12px",
                  borderRadius: 8,
                  border: "1px solid #6366F1",
                  backgroundColor: "#EEF2FF",
                  color: "#4338CA",
                  cursor: busy ? "not-allowed" : "pointer",
                }}
              >
                撤销拒绝
              </button>
            )}
          </div>
          {item.stage === "quote_rejected" && (
            <div style={{ fontSize: 11, color: "#6B7280", marginTop: 4 }}>
              当前为已拒绝报价；可点击「撤销拒绝」恢复为待审核价格。
              {item.quoteRejectedAt ? (
                <span> 拒绝时间：{String(item.quoteRejectedAt)}</span>
              ) : null}
            </div>
          )}
        </>
      )}

      {(stageKey === "pendingShippingAddress" ||
        stageKey === "pendingSample" ||
        stageKey === "pendingDraft") && (
        renderQuoteOptionsTable()
      )}

      {stageKey === "pendingSample" && needSample && (
        <>
          {labelRow("Full Name", shipping.fullName || shipping.name)}
          {labelRow("Country", shipping.country)}
          {labelRow("State/Province", shipping.state || shipping.province)}
          {labelRow("City", shipping.city)}
          {labelRow(
            "Address Line",
            shipping.addressLine || shipping.addressLine1 || shipping.address
          )}
          {labelRow("Post/Zip Code", shipping.postalCode || shipping.zip)}
          {labelRow("Telephone", shipping.phone || shipping.telephone)}
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              patchExecution("confirmShip", username, {
                shippingAddress: shipping,
              })
            }
            style={{
              alignSelf: "flex-start",
              marginTop: 4,
              padding: "4px 12px",
              borderRadius: 8,
              border: "1px solid #4F46E5",
              backgroundColor: "#EEF2FF",
              color: "#3730A3",
              cursor: busy ? "not-allowed" : "pointer",
            }}
          >
            {busy ? "处理中…" : "确认已寄出样品"}
          </button>
        </>
      )}

      {stageKey === "pendingDraft" && (
        <>
          {rejectedPendingDraft ? (
            <span
              style={{
                alignSelf: "flex-start",
                fontSize: 11,
                padding: "2px 8px",
                borderRadius: 999,
                backgroundColor: "#FEF3C7",
                color: "#92400E",
                whiteSpace: "nowrap",
              }}
            >
              已反馈，待修改后重新提交
            </span>
          ) : null}
          {labelRow("最新脚本", renderDeliverableRef(latestScript))}
          {latestScript?.content && !latestScript?.attachment ? (
            <ExecutionProgressCollapsibleRow
              label="脚本正文"
              text={latestScript.content}
              expanded={scriptContentExpanded}
              onToggle={setScriptContentExpanded}
              useMarkdown={false}
            />
          ) : null}
          {isVideoBucket ? (
            <>{labelRow("最新视频", renderDeliverableRef(latestVideoEntry))}</>
          ) : null}
          {draftReviewable && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  patchExecution("approveDraft", username, {
                    draftLink,
                    kind: isScriptBucket ? "script" : "video_draft",
                  })
                }
                style={{
                  padding: "4px 12px",
                  borderRadius: 8,
                  border: "1px solid #10B981",
                  backgroundColor: "#ECFDF5",
                  color: "#047857",
                  cursor: busy ? "not-allowed" : "pointer",
                }}
              >
                {busy
                  ? "处理中…"
                  : isScriptBucket
                  ? "通过脚本"
                  : "同意草稿"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const feedback = window.prompt("修改建议（必填）") ?? "";
                  const trimmed = feedback.trim();
                  if (!trimmed) {
                    window.alert("请填写修改建议后再提交");
                    return;
                  }
                  patchExecution("rejectDraft", username, {
                    draftLink,
                    feedback: trimmed.slice(0, 2000),
                    kind: isScriptBucket ? "script" : "video_draft",
                  });
                }}
                style={{
                  padding: "4px 12px",
                  borderRadius: 8,
                  border: "1px solid #F59E0B",
                  backgroundColor: "#FFFBEB",
                  color: "#B45309",
                  cursor: busy ? "not-allowed" : "pointer",
                }}
              >
                不同意并反馈
              </button>
            </div>
          )}
        </>
      )}

      {stageKey === "published" && (
        <>
          {renderQuoteOptionsTable()}
          <ExecutionProgressPublishedVideos item={item} />
        </>
      )}
      {(() => {
        const embeddedCount =
          (Array.isArray(quoteNegotiation) ? quoteNegotiation.length : 0) +
          (Array.isArray(deliverablesTimeline)
            ? deliverablesTimeline.length
            : 0);
        const sectionCount = Math.max(
          Number(item.communicationCount || 0),
          embeddedCount
        );
        if (sectionCount <= 0) return null;
        return (
          <ExecutionProgressCommunicationSection
            campaignId={campaignId}
            username={username}
            count={sectionCount}
            unreadCount={unreadCount}
            expanded={communicationExpanded}
            onToggle={() => setCommunicationExpanded((v) => !v)}
          />
        );
      })()}
    </div>
  );
}

export default function HomePage() {
  // 统一的初始状态（服务端和客户端一致）
  const defaultMessage = cloneWelcomeMessages();


  const [messages, setMessages] = useState(defaultMessage);
  // 初始化 context，包含 workflowState
  const [context, setContext] = useState({
    workflowState: "idle", // 初始状态为空闲
  });
  const [mounted, setMounted] = useState(false);
  const [imageErrors, setImageErrors] = useState({});
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [importListUploading, setImportListUploading] = useState(false);
  const [pendingChatAttachments, setPendingChatAttachments] = useState([]);
  const [inputFocused, setInputFocused] = useState(false);
  const [expandedThinking, setExpandedThinking] = useState({}); // 记录哪些消息的思考过程已展开
  const [thinkingMode, setThinkingMode] = useState({}); // 记录每个消息的思考模式：'simple' | 'detailed'
  const isDevelopment = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'); // 开发环境标识
  const messagesEndRef = useRef(null);
  const importListFileInputRef = useRef(null);
  /** 与 React state 同步，供异步聊天流判断当前是否在原会话视图 */
  const currentSessionIdRef = useRef(null);
  /** messages/context 当前绑定的 sessionId，须与 currentSessionId 一致才允许发送/保存 */
  const messagesBoundSessionIdRef = useRef(null);
  /** 当前会话 createdAt（ISO），供 merge 阻断跨 Campaign 误入 */
  const currentSessionCreatedAtRef = useRef(null);
  /** 切换 Campaign 进行中，禁止发送以免串会话 */
  const sessionSwitchingRef = useRef(false);
  /** 进行中的聊天回合草稿（sessionId + messages），切换 Campaign 后仍保存到发起会话 */
  const chatDraftRef = useRef(null);
  /** 进行中的聊天回合草稿（按 sessionId 分桶），允许切换 Campaign 后旧回复仍归位 */
  const chatDraftsBySessionRef = useRef(new Map());
  /** 本轮 send 绑定的 sessionId（与 ref 同步，避免 setState 滞后导致 UI 不更新） */
  const activeChatSessionRef = useRef(null);
  /** 正在等待回复的 sessionId 集合，用于避免不同 Campaign 互相阻塞 */
  const activeChatSessionIdsRef = useRef(new Set());
  /** 各 session 待发送附件（切换 Campaign 时保留，回到原会话可继续发送） */
  const pendingAttachmentsBySessionRef = useRef(new Map());
  /** 各 session 输入框文字草稿（切换 Campaign 时保留，回到原会话可继续编辑） */
  const inputDraftBySessionRef = useRef(new Map());
  const shouldAutoScrollRef = useRef(true); // 是否应该自动滚动
  /** 刷新/切换会话后强制滚到底部（绕过「用户不在底部」检测） */
  const forceScrollToBottomRef = useRef(true);
  const chatContainerRef = useRef(null); // 聊天容器的引用
  const localStorageSaveTimerRef = useRef(null); // localStorage 保存节流定时器（避免流式更新时频繁 JSON.stringify 卡顿）
  const sseDebugRef = useRef({ influencerCount: 0, analyzing: null, lastDetailLen: 0 }); // SSE 调试用（仅本地）
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false); // 左侧菜单栏是否收起
  const [middlePanelWidth, setMiddlePanelWidth] = useState(50); // 中间面板宽度百分比（默认50%）
  const isResizingRef = useRef(false); // 是否正在左右调整大小
  const resizeStartXRef = useRef(0); // 开始调整时的鼠标X坐标
  const resizeStartWidthRef = useRef(50); // 开始调整时的中间面板宽度
  /** 由 currentSessionId 从 DB 解析的 campaignId（权威来源，避免 context.campaignId 脏数据） */
  const [resolvedCampaignId, setResolvedCampaignId] = useState(null);
  const [resolvedCampaignStatus, setResolvedCampaignStatus] = useState(null);
  const resolvedCampaignIdRef = useRef(null);
  const resolveCampaignRequestRef = useRef(0);
  const switchSessionRequestRef = useRef(0);
  const resolveCampaignSessionRef = useRef(null);
  /** 当前 keywordWorkNotes 归属的 campaignId，切换 campaign 时置 null 以防跨 campaign 合并 */
  const keywordWorkNotesCampaignRef = useRef(null);
  /** 当前 keywordWorkNotes 归属的 sessionId，与 campaignId 双校验 */
  const keywordWorkNotesSessionRef = useRef(null);
  const [executionStatus, setExecutionStatus] = useState(null); // 执行阶段右侧「执行进度」数据
  const [executionLoading, setExecutionLoading] = useState(false);
  const [executionLoadingMore, setExecutionLoadingMore] = useState(false);
  const [executionError, setExecutionError] = useState(null);
  const [executionConfig, setExecutionConfig] = useState(null); // 执行阶段右侧「工作笔记」用到的执行节奏 & 汇报配置
  const [executionConfigError, setExecutionConfigError] = useState(null);
  const executionRequests = useRef(new Set());
  const [patchingIds, setPatchingIds] = useState(() => new Set());
  const [executionExportingStage, setExecutionExportingStage] = useState(null); // 正在导出的执行阶段 key
  const [keywordWorkNotes, setKeywordWorkNotes] = useState([]); // 执行阶段关键词任务简版工作笔记
  const [activeExecutionStage, setActiveExecutionStage] = useState("contacted"); // 执行进度当前选中的阶段
  const [activeAnalyzedSubTab, setActiveAnalyzedSubTab] = useState("recommended"); // 已分析子 Tab
  const [countryTab, setCountryTab] = useState("missing");
  const [activePendingPriceSubTab, setActivePendingPriceSubTab] = useState("pending"); // 待审核价格子 Tab
  const [activePendingSampleSubTab, setActivePendingSampleSubTab] = useState("confirmInfo"); // 待寄样品子 Tab
  const [activePendingDraftSubTab, setActivePendingDraftSubTab] = useState("script"); // 待审核草稿子 Tab：script=待审核脚本 / video=待审核视频
  const [highlightExecutionUsername, setHighlightExecutionUsername] = useState(null);
  const [pendingPriceSearchOpen, setPendingPriceSearchOpen] = useState(false);
  const [pendingPriceSearchQuery, setPendingPriceSearchQuery] = useState("");
  const [pendingPriceSearchBusy, setPendingPriceSearchBusy] = useState(false);
  const [pendingPriceSearchMessage, setPendingPriceSearchMessage] = useState("");
  const pendingPriceSearchInputRef = React.useRef(null);
  // 评论数据分析（LLM）：key = "platform:username"
  const [commentAnalysisMap, setCommentAnalysisMap] = useState({});
  const pendingFocusExecutionUsernameRef = useRef(null);
  const [executionLocateState, setExecutionLocateState] = useState(null); // { status, handle, message? }：点击特殊请求红人后的定位状态
  const executionLocateStageRef = useRef(null); // 定位中正在加载的阶段；期间跳过正常首屏/翻页加载，避免并发覆盖
  const executionLocateSubtabRef = useRef(null); // { stage, subtab }：定位指定子 Tab，防止被重置 effect 覆盖
  const executionLocateAbortRef = useRef(null);
  /** 执行面板「已分析」Tab：match_analysis 分页列表（GET .../candidates?analyzed=1） */
  const [analyzedCandidatesItems, setAnalyzedCandidatesItems] = useState([]);
  const [analyzedCandidatesNextBeforeId, setAnalyzedCandidatesNextBeforeId] = useState(null);
  const [analyzedCandidatesLoading, setAnalyzedCandidatesLoading] = useState(false);
  const [analyzedCandidatesLoadingMore, setAnalyzedCandidatesLoadingMore] = useState(false);
  const [analyzedCandidatesError, setAnalyzedCandidatesError] = useState(null);
  /** 已成功拉取首屏的 campaignId；切换 campaign 时置 null */
  const [analyzedCandidatesReadyCampaignId, setAnalyzedCandidatesReadyCampaignId] = useState(null);
  /** 候选表 match_analysis IS NOT NULL 的总条数（与 Tab「已分析」数字一致） */
  const [analyzedCandidatesTotal, setAnalyzedCandidatesTotal] = useState(null);
  /** 与 partitionAnalyzedCandidates 规则一致的全库统计（来自 candidates 聚合接口） */
  const [analyzedDbRecommendedCount, setAnalyzedDbRecommendedCount] = useState(null);
  const [analyzedDbNotRecommendedCount, setAnalyzedDbNotRecommendedCount] = useState(null);
  /** 「禁止联系」子 Tab：do_not_contact=1 的候选（id 倒序分页） */
  const [analyzedExcludedItems, setAnalyzedExcludedItems] = useState([]);
  const [analyzedExcludedNextId, setAnalyzedExcludedNextId] = useState(null);
  const [analyzedExcludedTotal, setAnalyzedExcludedTotal] = useState(null);
  const [analyzedExcludedLoading, setAnalyzedExcludedLoading] = useState(false);
  const [analyzedExcludedLoadingMore, setAnalyzedExcludedLoadingMore] = useState(false);
  const [analyzedExcludedError, setAnalyzedExcludedError] = useState(null);
  const [analyzedExcludedReadyCampaignId, setAnalyzedExcludedReadyCampaignId] = useState(null);
  const analyzedPagingInFlightRef = useRef(false);
  const analyzedExcludedPagingInFlightRef = useRef(false);
  const executionPagingInFlightRef = useRef(false);
  const executionCacheRef = useRef(new Map());
  const analyzedCacheRef = useRef(new Map());
  const executionStageByCampaignRef = useRef(new Map());
  const executionRequestRef = useRef(new Map());
  const executionRequestSequenceRef = useRef(0);
  const executionCampaignSessionRef = useRef(null);
  const analyzedRequestRef = useRef(null);
  const executionProgressListRef = useRef(null);
  const executionInfiniteSentinelRef = useRef(null);
  const analyzedInfiniteSentinelRef = useRef(null);
  const analyzedExcludedInfiniteSentinelRef = useRef(null);
  // 卡片操作（同意/拒绝/撤销拒绝/通过草稿/反馈/确认寄样）后保持右栏列表滚动位置
  const executionScrollAnchorRef = useRef(null); // { scrollTop, cardId, cardOffset }
  const executionScrollAnchorTimerRef = useRef(null);

  /**
   * 记录右栏卡片列表的滚动锚点。
   * 规则：以「被操作卡片之后的第一张卡片」为锚（被操作卡片是最后一张时退化为前一张），
   * 目标屏幕位置＝被操作卡片原来的位置，这样卡片消失后后面的卡片顶上来、视线停在原处。
   */
  const rememberExecutionListScroll = useCallback((influencerId, keepCurrent = false) => {
    if (typeof window === "undefined") return;
    const container = executionProgressListRef.current;
    if (!container) return;
    const anchor = { scrollTop: container.scrollTop, cardId: null, cardOffset: null };
    const top = container.getBoundingClientRect().top;
    const firstVisible = !influencerId && Array.from(container.querySelectorAll('[id^="execution-row-"]'))
      .find(el => el.getBoundingClientRect().bottom > top);
    const handle = firstVisible ? firstVisible.id.slice("execution-row-".length) : String(influencerId || "").trim();
    if (handle) {
      const rowEl = document.getElementById(`execution-row-${handle}`);
      if (rowEl && container.contains(rowEl)) {
        const bounds = container.getBoundingClientRect();
        const rect = rowEl.getBoundingClientRect();
        if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return;
        const containerTop = bounds.top;
        const rowOffset = rowEl.getBoundingClientRect().top - containerTop;
        const siblings = Array.from(
          container.querySelectorAll('[id^="execution-row-"]')
        );
        const index = siblings.indexOf(rowEl);
        const nextEl = index >= 0 ? siblings[index + 1] : null;
        const prevEl = index > 0 ? siblings[index - 1] : null;
        const targetEl = keepCurrent ? rowEl : nextEl || prevEl;
        if (targetEl?.id) {
          anchor.cardId = targetEl.id;
          // next：它顶到被操作卡片的位置；prev：它自身位置不变
          anchor.cardOffset =
            targetEl === nextEl
              ? rowOffset
              : targetEl.getBoundingClientRect().top - containerTop;
        }
      }
    }
    executionScrollAnchorRef.current = anchor;
    if (executionScrollAnchorTimerRef.current) {
      window.clearTimeout(executionScrollAnchorTimerRef.current);
    }
    // 锚点保留一小段时间，覆盖操作后的几次渲染；结束后清空，
    // 还原只在 executionStatus 变化的那几次渲染里触发，不会与用户后续手动滚动打架。
    executionScrollAnchorTimerRef.current = window.setTimeout(() => {
      executionScrollAnchorRef.current = null;
      executionScrollAnchorTimerRef.current = null;
    }, 3000);
  }, []);

  /** 把右栏卡片列表滚动位置还原到记录的锚点（在 DOM 更新后的布局阶段调用） */
  const restoreExecutionListScroll = useCallback(() => {
    const container = executionProgressListRef.current;
    const anchor = executionScrollAnchorRef.current;
    if (!container || !anchor) return;
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    let target = anchor.scrollTop;
    if (anchor.cardId) {
      const el = document.getElementById(anchor.cardId);
      if (el && container.contains(el)) {
        const delta =
          el.getBoundingClientRect().top -
          container.getBoundingClientRect().top -
          anchor.cardOffset;
        target = container.scrollTop + delta;
      }
    }
    const next = Math.max(0, Math.min(target, maxScrollTop));
    if (Math.abs(next - container.scrollTop) > 0.5) {
      container.scrollTop = next;
    }
  }, []);

  // 执行进度数据每次更新（卡片操作后的本地就地更新）都在绘制前还原滚动位置，避免看到跳动
  useIsomorphicLayoutEffect(() => {
    if (!executionScrollAnchorRef.current) return;
    restoreExecutionListScroll();
    executionScrollAnchorRef.current = null;
  }, [executionStatus, restoreExecutionListScroll]);

  // 组件卸载时清掉锚点定时器
  useEffect(
    () => () => {
      if (executionScrollAnchorTimerRef.current) {
        window.clearTimeout(executionScrollAnchorTimerRef.current);
        executionScrollAnchorTimerRef.current = null;
      }
    },
    []
  );
  const [binComputerView, setBinComputerView] = useState("overview"); // 执行阶段：执行总览 / 工作笔记 / 工作实况
  const [workLiveUnreadCount, setWorkLiveUnreadCount] = useState(0); // 工作实况页签未读提醒
  const binComputerViewRef = useRef("overview");
  const workLiveAutoSwitchedRef = useRef(false); // 本轮是否已自动切到工作实况
  const workLiveUserPinnedNonLiveRef = useRef(false); // 本轮用户是否手动切到非工作实况页签（执行总览/工作笔记）
  const workLiveEventSourceRef = useRef(null); // 执行阶段工作实况 SSE（对齐 /api/chat 事件）
  const [workLiveThinking, setWorkLiveThinking] = useState(EMPTY_WORK_LIVE_THINKING);
  const sessionPersistSnapshotRef = useRef({ sessionId: null, fingerprint: "" });
  const loadingRef = useRef(false); // 供会话消息轮询读取最新 loading，避免闭包陈旧
  const [campaignSessions, setCampaignSessions] = useState([]); // Campaign 草稿列表
  const [publishedSessions, setPublishedSessions] = useState([]); // 已发布 Campaign 列表
  // 未读提示：侧栏汇总 sessionId -> { chat, red, total }
  const [unreadSummary, setUnreadSummary] = useState({});
  // 未读提示：当前 campaign 明细 { campaignId, byStage, byInfluencer, total }
  const [unreadDetail, setUnreadDetail] = useState(null);
  const unreadDetailReqSeqRef = useRef(0);
  const lastMarkedSessionRef = useRef(null);
  const publishedSessionGroups = useMemo(() => {
    const running = [];
    const paused = [];
    const completed = [];
    for (const s of publishedSessions) {
      if (s.campaignStatus === "paused") paused.push(s);
      else if (s.campaignStatus === "completed") completed.push(s);
      else running.push(s);
    }
    return { running, paused, completed };
  }, [publishedSessions]);
  /** 草稿区：排除已出现在「已发布」列表的会话（与 tiktok_campaign 权威状态对齐） */
  const draftCampaignSessions = useMemo(() => {
    const publishedIds = new Set(publishedSessions.map((s) => s.id));
    return campaignSessions.filter((s) => !publishedIds.has(s.id));
  }, [campaignSessions, publishedSessions]);
  const chatRenderableItems = useMemo(
    () => buildChatRenderableItems(messages),
    [messages]
  );
  const [currentSessionId, setCurrentSessionId] = useState(null); // 当前会话 ID
  const [loadingSessions, setLoadingSessions] = useState(false); // 加载草稿列表状态
  const [sessionsError, setSessionsError] = useState(null); // 加载草稿列表的错误信息
  const [sessionRowHoverId, setSessionRowHoverId] = useState(null);
  const [sessionRowMenuId, setSessionRowMenuId] = useState(null);
  const [renamingSessionId, setRenamingSessionId] = useState(null);
  const [renameInputValue, setRenameInputValue] = useState("");
  const renameInputRef = useRef(null);
  const renameBaselineRef = useRef({ id: null, title: "" });
  const renameValueRef = useRef("");
  const renamingSessionIdRef = useRef(null);
  const ignoreRenameBlurRef = useRef(false);

  const [authUser, setAuthUser] = useState(null); // { companyName, username, isAdmin, balance, isActingAs, realUser } | null
  const showKeywordWorkNotes = isBinAdminAccount(authUser);
  const [authChecked, setAuthChecked] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [rechargeModalOpen, setRechargeModalOpen] = useState(false);
  const [aboutModalOpen, setAboutModalOpen] = useState(false);
  const [billingPanelOpen, setBillingPanelOpen] = useState(false);
  const [adminAccountPanelOpen, setAdminAccountPanelOpen] = useState(false);
  const [adminAccountPanelTab, setAdminAccountPanelTab] = useState("create");
  const [switchPanelOpen, setSwitchPanelOpen] = useState(false);
  const [switchQuery, setSwitchQuery] = useState("");
  const [switchUsers, setSwitchUsers] = useState([]);
  const [switchLoading, setSwitchLoading] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const [loginCompany, setLoginCompany] = useState("");
  const [loginUser, setLoginUser] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [loginErr, setLoginErr] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const pendingSendRef = useRef(null); // 未登录拦截发送后，登录成功自动重试
  /** 已登录即显示左侧栏（退出 / 管理员入口在侧栏底部，不再使用顶栏） */
  const showCampaignSidebar = Boolean(authUser);
  const prevSidForSidebarRef = useRef(null);

  // 从「无会话」进入「有会话」时左侧栏默认展开
  useEffect(() => {
    currentSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  useEffect(() => {
    if (!currentSessionId) return;
    pendingAttachmentsBySessionRef.current.set(currentSessionId, pendingChatAttachments);
  }, [currentSessionId, pendingChatAttachments]);

  useEffect(() => {
    if (!currentSessionId) return;
    inputDraftBySessionRef.current.set(currentSessionId, input);
  }, [currentSessionId, input]);

  useEffect(() => {
    if (authUser && currentSessionId != null && prevSidForSidebarRef.current == null) {
      setSidebarCollapsed(false);
    }
    prevSidForSidebarRef.current = currentSessionId;
  }, [authUser, currentSessionId]);

  useEffect(() => {
    if (!sessionRowMenuId) return;
    const onDown = (e) => {
      const root = document.querySelector(`[data-session-menu-root="${sessionRowMenuId}"]`);
      if (root && !root.contains(e.target)) {
        setSessionRowMenuId(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [sessionRowMenuId]);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const onDown = (e) => {
      const root = document.querySelector("[data-account-menu-root]");
      if (root && !root.contains(e.target)) {
        setAccountMenuOpen(false);
        setSwitchPanelOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [accountMenuOpen]);

  useEffect(() => {
    if (!accountMenuOpen || !switchPanelOpen || !(authUser?.isAdmin || authUser?.isCompanyAdmin)) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      setSwitchLoading(true);
      try {
        const qs = new URLSearchParams();
        if (switchQuery.trim()) qs.set("q", switchQuery.trim());
        qs.set("limit", "50");
        const r = await fetch(`/api/admin/switchable-users?${qs.toString()}`, {
          credentials: "include",
        });
        const d = await r.json().catch(() => ({}));
        if (!cancelled && d.success) setSwitchUsers(d.users || []);
      } catch {
        if (!cancelled) setSwitchUsers([]);
      } finally {
        if (!cancelled) setSwitchLoading(false);
      }
    }, switchQuery.trim() ? 300 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [accountMenuOpen, switchPanelOpen, switchQuery, authUser?.isAdmin, authUser?.isCompanyAdmin]);

  useEffect(() => {
    renamingSessionIdRef.current = renamingSessionId;
  }, [renamingSessionId]);

  useEffect(() => {
    if (!renamingSessionId) return;
    const id = requestAnimationFrame(() => {
      const el = renameInputRef.current;
      if (!el) return;
      el.focus();
      el.select();
    });
    return () => cancelAnimationFrame(id);
  }, [renamingSessionId]);

  // 输入框自适应高度（欢迎页大输入框 + 底部输入框共用同一输入值）
  const inputTextAreaRefMain = useAutoResizeTextArea(input, 220);
  const inputTextAreaRefFooter = useAutoResizeTextArea(input, 220);

  /** 是否进入执行 UI：以 tiktok_campaign.status 为准（running / paused / completed） */
  const isExecutionPhaseGlobal = shouldShowBinComputerPanel({
    campaignId: resolvedCampaignId,
    campaignStatus: resolvedCampaignStatus,
  });

  const showBinComputerPanelEffective = isExecutionPhaseGlobal;

  const refreshSessionCampaignFromDb = useCallback(async (sessionId) => {
    if (!sessionId) {
      setResolvedCampaignId(null);
      setResolvedCampaignStatus(null);
      resolveCampaignSessionRef.current = null;
      return;
    }

    const reqId = ++resolveCampaignRequestRef.current;
    const sessionChanged = resolveCampaignSessionRef.current !== sessionId;
    resolveCampaignSessionRef.current = sessionId;
    if (sessionChanged) {
      setExecutionStatus(null);
      setExecutionConfig(null);
      setExecutionError(null);
      setKeywordWorkNotes([]);
      keywordWorkNotesCampaignRef.current = null;
    }

    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/campaign`,
        { credentials: "include" }
      );
      const data = await res.json().catch(() => ({}));
      if (reqId !== resolveCampaignRequestRef.current) return;

      if (!res.ok || !data.success || !data.campaignId) {
        // Keep the bound Campaign visible through rate limits and transient failures.
        if ([401, 403, 404].includes(res.status)) {
          setResolvedCampaignId(null);
          setResolvedCampaignStatus(null);
        }
        return;
      }

      const dbCampaignId = String(data.campaignId);
      const dbStatus =
        typeof data.status === "string" && data.status.trim()
          ? data.status.trim()
          : "running";
      setResolvedCampaignId(dbCampaignId);
      setResolvedCampaignStatus(dbStatus);
      if (data.promoted) void loadCampaignSessions({ silent: true });
      if (isExecutionUiCampaignStatus(dbStatus)) {
        setContext((prev) => {
          const base = prev && typeof prev === "object" ? prev : {};
          const needsPatch =
            base.campaignId !== dbCampaignId ||
            base.published !== true ||
            base.workflowState !== "published";
          if (!needsPatch) return prev;
          const next = {
            ...base,
            campaignId: dbCampaignId,
            published: true,
            workflowState: "published",
          };
          fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: "PUT",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ context: next }),
          }).catch((err) => {
            console.warn("[HomePage] 同步执行阶段 context 失败:", err);
          });
          return next;
        });
      }
    } catch (e) {
      if (reqId === resolveCampaignRequestRef.current) {
        console.error("[HomePage] 解析 session campaign 失败:", e);
      }
    }
  }, []);

  // Re-resolve only when the selected session or its Campaign metadata changes.
  const selectedPublishedSession = publishedSessions.find((item) => item.id === currentSessionId);
  const selectedPublishedCampaignId = selectedPublishedSession?.campaignId;
  const selectedPublishedCampaignStatus = selectedPublishedSession?.campaignStatus;
  useEffect(() => {
    if (sessionSwitchingRef.current) return;
    if (!currentSessionId) {
      resolveCampaignRequestRef.current += 1;
      setResolvedCampaignId(null);
      setResolvedCampaignStatus(null);
      resolveCampaignSessionRef.current = null;
      return;
    }
    if (
      selectedPublishedCampaignId &&
      isExecutionUiCampaignStatus(selectedPublishedCampaignStatus || "running")
    ) {
      setResolvedCampaignId(String(selectedPublishedCampaignId));
      setResolvedCampaignStatus(selectedPublishedCampaignStatus || "running");
    } else if (resolveCampaignSessionRef.current !== currentSessionId) {
      setResolvedCampaignId(null);
      setResolvedCampaignStatus(null);
    }
    refreshSessionCampaignFromDb(currentSessionId);
  }, [currentSessionId, refreshSessionCampaignFromDb, selectedPublishedCampaignId, selectedPublishedCampaignStatus]);

  // 切换 session 时立即清空工作笔记，避免 resolvedCampaignId 滞后期间仍展示/回填上一份 campaign
  useEffect(() => {
    keywordWorkNotesSessionRef.current = currentSessionId;
    keywordWorkNotesCampaignRef.current = null;
    setKeywordWorkNotes([]);
  }, [currentSessionId]);

  useEffect(() => {
    binComputerViewRef.current = binComputerView;
  }, [binComputerView]);

  useEffect(() => {
    if (!isExecutionPhaseGlobal) {
      executionLocateAbortRef.current?.abort();
      executionLocateAbortRef.current = null;
      executionLocateStageRef.current = null;
      executionLocateSubtabRef.current = null;
      pendingFocusExecutionUsernameRef.current = null;
      setExecutionLocateState(null);
      setHighlightExecutionUsername(null);
      setBinComputerView("overview");
      setWorkLiveUnreadCount(0);
      setKeywordWorkNotes([]);
      workLiveAutoSwitchedRef.current = false;
      workLiveUserPinnedNonLiveRef.current = false;
      setAnalyzedCandidatesItems([]);
      setAnalyzedCandidatesNextBeforeId(null);
      setAnalyzedCandidatesError(null);
      setAnalyzedCandidatesReadyCampaignId(null);
      setAnalyzedCandidatesTotal(null);
      setAnalyzedDbRecommendedCount(null);
      setAnalyzedDbNotRecommendedCount(null);
      setAnalyzedCandidatesLoading(false);
      setAnalyzedCandidatesLoadingMore(false);
      setAnalyzedExcludedItems([]);
      setAnalyzedExcludedNextId(null);
      setAnalyzedExcludedTotal(null);
      setAnalyzedExcludedLoading(false);
      setAnalyzedExcludedLoadingMore(false);
      setAnalyzedExcludedError(null);
      setAnalyzedExcludedReadyCampaignId(null);
      setActiveExecutionStage("contacted");
    }
  }, [isExecutionPhaseGlobal]);

  const mergeExecutionStatusPage = React.useCallback(
    (prev, data, stageKey, append = false, subTab = null) => {
    if (!data) return prev;
    const colKey =
      stageKey === "pendingDraft" && subTab
        ? subTab === "script"
          ? "pendingDraftScript"
          : "pendingDraftVideo"
        : stageKey;
    const pageKey =
      subTab && stageKey === "pendingDraft" ? `${stageKey}:${subTab}` : stageKey;
    const base =
      prev && prev.campaignId === data.campaignId
        ? prev
        : {
            ...data,
            columns: {
              contacted: [],
              pendingPrice: [],
              pendingShippingAddress: [],
              pendingSample: [],
              pendingDraft: [],
              pendingDraftScript: [],
              pendingDraftVideo: [],
              published: [],
            },
          };
    const incomingColumns = data.columns || {};
    const nextColumns = {
      contacted: base.columns?.contacted || [],
      pendingPrice: base.columns?.pendingPrice || [],
      pendingShippingAddress: base.columns?.pendingShippingAddress || [],
      pendingSample: base.columns?.pendingSample || [],
      pendingDraft: base.columns?.pendingDraft || [],
      pendingDraftScript: base.columns?.pendingDraftScript || [],
      pendingDraftVideo: base.columns?.pendingDraftVideo || [],
      published: base.columns?.published || [],
    };

    if (stageKey === "pendingSample") {
      for (const key of ["pendingShippingAddress", "pendingSample"]) {
        const incoming = Array.isArray(incomingColumns[key]) ? incomingColumns[key] : [];
        nextColumns[key] = append
          ? Array.from(
              new Map(
                [...nextColumns[key], ...incoming].map((item) => [item?.id, item])
              ).values()
            )
          : incoming;
      }
    } else if (colKey && nextColumns[colKey]) {
      const incoming = Array.isArray(incomingColumns[colKey])
        ? incomingColumns[colKey]
        : Array.isArray(incomingColumns[stageKey])
        ? incomingColumns[stageKey]
        : [];
      nextColumns[colKey] = append
        ? Array.from(
            new Map(
              [...nextColumns[colKey], ...incoming].map((item) => [item?.id, item])
            ).values()
          )
        : incoming;
    } else {
      for (const key of ["contacted", "pendingPrice", "pendingShippingAddress", "pendingSample", "pendingDraft", "pendingDraftScript", "pendingDraftVideo", "published"]) {
        nextColumns[key] = Array.isArray(incomingColumns[key]) ? incomingColumns[key] : [];
      }
    }

    return {
      ...base,
      ...data,
      columns: nextColumns,
      totalByStage: data.totalByStage || base.totalByStage || {},
      page: {
        ...(base.page || {}),
        ...(data.page || {}),
        nextCursorByStage: {
          ...(base.page?.nextCursorByStage || {}),
          ...(stageKey
            ? { [pageKey]: data.page?.nextCursorByStage?.[stageKey] ?? data.page?.nextCursor ?? null }
            : data.page?.nextCursorByStage || {}),
        },
      },
    };
  },
  []);

  /** 定位目标时直接把精确命中的单条执行记录并入对应列，避免逐页扫描数千条记录 */
  const injectExecutionStatusItem = React.useCallback(
    (campaignId, item, columnKey, fallbackStatus = null) => {
      if (!campaignId || !item?.id || !columnKey) return;
      setExecutionStatus((prev) => {
        const base =
          prev && String(prev.campaignId) === String(campaignId)
            ? prev
            : fallbackStatus?.campaignId
            ? fallbackStatus
            : null;
        if (!base) return prev;
        const existing = Array.isArray(base.columns?.[columnKey])
          ? base.columns[columnKey]
          : [];
        if (existing.some((row) => row?.id === item.id)) return base;
        const next = {
          ...base,
          columns: {
            ...base.columns,
            [columnKey]: [...existing, item],
          },
        };
        const cached = executionCacheRef.current.get(campaignId);
        executionCacheRef.current.set(campaignId, {
          ...(cached || {}),
          data: next,
          fetchedAtByStage: cached?.fetchedAtByStage || {},
        });
        return next;
      });
    },
    []
  );

  /** 定位已分析列表：按游标逐页加载，直到目标红人进入已加载 items（不依赖滚动触发翻页） */
  const loadAnalyzedUntilFound = React.useCallback(
    async (handle, cid, signal) => {
      executionLocateStageRef.current = "analyzed";
      setExecutionLocateState({ status: "loading", handle });
      setActiveExecutionStage("analyzed");
      const MAX_PAGES = 40;
      try {
        let cursor = null;
        for (let page = 1; page <= MAX_PAGES; page += 1) {
          if (signal?.aborted) return;
          const q = new URLSearchParams({ analyzed: "1", limit: "30" });
          if (cursor) q.set("beforeId", cursor);
          const res = await fetch(`/api/campaigns/${cid}/candidates?${q.toString()}`, {
            signal,
            cache: "no-store",
          });
          const data = await res.json().catch(() => ({}));
          if (signal?.aborted || resolvedCampaignIdRef.current !== cid) return;
          if (!res.ok || !data.success) throw new Error(data.error || "加载已分析列表失败");
          const pageItems = Array.isArray(data.data) ? data.data : [];
          const nextCursor =
            data.nextBeforeId != null && data.nextBeforeId !== ""
              ? String(data.nextBeforeId)
              : null;
          setAnalyzedCandidatesItems((prev) => {
            const items = Array.from(
              new Map([...prev, ...pageItems].map((item) => [item?.id, item])).values()
            );
            const cached = analyzedCacheRef.current.get(cid) || {};
            analyzedCacheRef.current.set(cid, {
              ...cached,
              items,
              nextBeforeId: nextCursor,
              fetchedAt: Date.now(),
            });
            return items;
          });
          setAnalyzedCandidatesNextBeforeId(nextCursor);
          if (page === 1) {
            if (data.totalMatchAnalysisCount != null) {
              setAnalyzedCandidatesTotal(Number(data.totalMatchAnalysisCount));
            }
            if (
              data.analyzedRecommendedDbCount != null &&
              data.analyzedNotRecommendedDbCount != null
            ) {
              setAnalyzedDbRecommendedCount(Number(data.analyzedRecommendedDbCount));
              setAnalyzedDbNotRecommendedCount(Number(data.analyzedNotRecommendedDbCount));
            }
          }
          if (pageItems.some((row) => row?.id === handle)) {
            setAnalyzedCandidatesReadyCampaignId(cid);
            return;
          }
          if (!nextCursor) break;
          cursor = nextCursor;
        }
        if (signal?.aborted || resolvedCampaignIdRef.current !== cid) return;
        // 无论是否找到都标记首屏已就绪，避免定位结束后正常 effect 重新拉取覆盖已加载分页
        setAnalyzedCandidatesReadyCampaignId(cid);
        if (pendingFocusExecutionUsernameRef.current === handle) {
          setExecutionLocateState({
            status: "tooDeep",
            handle,
            message: "已加载前 1200 条仍未找到",
          });
          setHighlightExecutionUsername(null);
          pendingFocusExecutionUsernameRef.current = null;
        }
      } finally {
        executionLocateStageRef.current = null;
      }
    },
    []
  );

  /**
   * 定位红人所在阶段：先精确查询执行表（一次跨全部阶段），未命中再查候选表（已分析）。
   * @returns {Promise<{found: boolean, scope?: "execution"|"analyzed", stage?: string,
   *   columnKey?: string, subtab?: string|null, reason?: "notFound"|"error"|"stale",
   *   message?: string}>}
   */
  const locateExecutionInfluencer = React.useCallback(
    async (handle, cid) => {
      const sessionId = executionCampaignSessionRef.current;
      executionLocateAbortRef.current?.abort();
      const controller = new AbortController();
      executionLocateAbortRef.current = controller;
      setExecutionLocateState({ status: "locating", handle });

      const stillCurrent = () =>
        !controller.signal.aborted &&
        resolvedCampaignIdRef.current === cid &&
        executionCampaignSessionRef.current === sessionId;

      try {
        // 1) 执行表：usernameExact=1 一次精确查询，跨全部阶段
        const q1 = new URLSearchParams({ username: handle, usernameExact: "1", limit: "1" });
        const res1 = await fetch(`/api/campaigns/${cid}/execution-status?${q1.toString()}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        const d1 = await res1.json().catch(() => ({}));
        if (!stillCurrent()) return { found: false, reason: "stale" };
        if (!res1.ok || !d1.success) throw new Error(d1.error || "查询执行进度失败");
        let execColumn = null;
        let execItem = null;
        for (const key of EXECUTION_STAGE_COLUMN_KEYS) {
          const row = (d1.columns?.[key] || []).find(
            (candidate) => candidate?.id === handle
          );
          if (row) {
            execColumn = key;
            execItem = row;
            break;
          }
        }
        if (execColumn && execItem) {
          const stage =
            execColumn === "pendingShippingAddress" ? "pendingSample" : execColumn;
          let draftSubTab = null;
          if (execColumn === "pendingShippingAddress") {
            executionLocateSubtabRef.current = { stage: "pendingSample", subtab: "confirmInfo" };
            setActivePendingSampleSubTab("confirmInfo");
          } else if (execColumn === "pendingSample") {
            executionLocateSubtabRef.current = { stage: "pendingSample", subtab: "ready" };
            setActivePendingSampleSubTab("ready");
          } else if (execColumn === "pendingPrice") {
            const row = (d1.columns.pendingPrice || []).find((r) => r?.id === handle);
            const subtab = row?.stage === "quote_rejected" ? "rejected" : needsCountryReview(row) ? "country" : row?.budgetReview?.overBudget ? "overBudget" : "pending";
            if (subtab === "country") setCountryTab(row.countryReview);
            executionLocateSubtabRef.current = { stage: "pendingPrice", subtab };
            setActivePendingPriceSubTab(subtab);
          } else if (execColumn === "pendingDraft") {
            const row = (d1.columns.pendingDraft || []).find((r) => r?.id === handle);
            draftSubTab =
              row?.stage === "video_review" || row?.stage === "pending_video"
                ? "video"
                : "script";
            executionLocateSubtabRef.current = { stage: "pendingDraft", subtab: draftSubTab };
            setActivePendingDraftSubTab(draftSubTab);
          }
          setActiveExecutionStage(stage);
          const pageKey =
            draftSubTab && stage === "pendingDraft" ? `${stage}:${draftSubTab}` : stage;
          const pendingRequest = executionRequestRef.current.get(`${cid}:${pageKey}`);
          if (pendingRequest) {
            pendingRequest.controller.abort();
          }
          injectExecutionStatusItem(cid, execItem, execColumn, {
            ...d1,
            campaignId: cid,
          });
          return {
            found: true,
            scope: "execution",
            stage,
            columnKey: execColumn,
            subtab: draftSubTab,
          };
        }

        // 2) 候选表（已分析）：username 精确查询定位
        const q2 = new URLSearchParams({ analyzed: "1", username: handle, limit: "1" });
        const res2 = await fetch(`/api/campaigns/${cid}/candidates?${q2.toString()}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        const d2 = await res2.json().catch(() => ({}));
        if (!stillCurrent()) return { found: false, reason: "stale" };
        if (!res2.ok || !d2.success) throw new Error(d2.error || "查询已分析列表失败");
        const analyzedRow = (Array.isArray(d2.data) ? d2.data : []).find(
          (row) => row?.id === handle
        );
        if (analyzedRow) {
          const ir = analyzedRow?.matchAnalysis?.isRecommended;
          const subtab =
            ir === true || ((ir == null || ir === undefined) && analyzedRow?.shouldContact)
              ? "recommended"
              : "notRecommended";
          executionLocateSubtabRef.current = { stage: "analyzed", subtab };
          setActiveAnalyzedSubTab(subtab);
          await loadAnalyzedUntilFound(handle, cid, controller.signal);
          return { found: true, scope: "analyzed", stage: "analyzed", subtab };
        }

        // 执行表与已分析均无此红人
        if (stillCurrent() && pendingFocusExecutionUsernameRef.current === handle) {
          setExecutionLocateState({ status: "notFound", handle });
          setHighlightExecutionUsername(null);
          pendingFocusExecutionUsernameRef.current = null;
        }
        return { found: false, reason: "notFound" };
      } catch (e) {
        if (e?.name === "AbortError" || !stillCurrent()) {
          return { found: false, reason: "stale" };
        }
        console.error("[HomePage] 定位执行红人失败:", e);
        if (pendingFocusExecutionUsernameRef.current === handle) {
          setExecutionLocateState({
            status: "error",
            handle,
            message: e.message || "定位失败",
          });
          setHighlightExecutionUsername(null);
          pendingFocusExecutionUsernameRef.current = null;
        }
        return { found: false, reason: "error", message: e.message || "定位失败" };
      } finally {
        if (executionLocateAbortRef.current === controller) {
          executionLocateAbortRef.current = null;
        }
      }
    },
    [injectExecutionStatusItem, loadAnalyzedUntilFound]
  );

  const focusExecutionInfluencer = React.useCallback(
    async (username) => {
      const handle = String(username || "")
        .trim()
        .replace(/^@/, "");
      if (!handle) return { found: false, reason: "empty" };

      setBinComputerView("overview");
      setHighlightExecutionUsername(handle);
      const cid = resolvedCampaignId;

      // 快路径：已加载数据中直接命中
      const cols = executionStatus?.columns || {};
      let targetStage = null;
      const locateColumnKeys = [
        ...EXECUTION_STAGE_COLUMN_KEYS,
        "pendingDraftScript",
        "pendingDraftVideo",
      ];
      for (const key of locateColumnKeys) {
        if ((cols[key] || []).some((row) => row?.id === handle)) {
          targetStage =
            key === "pendingShippingAddress"
              ? "pendingSample"
              : key === "pendingDraftScript" || key === "pendingDraftVideo"
              ? "pendingDraft"
              : key;
          if (key === "pendingShippingAddress") {
            executionLocateSubtabRef.current = { stage: "pendingSample", subtab: "confirmInfo" };
            setActivePendingSampleSubTab("confirmInfo");
          } else if (key === "pendingSample") {
            executionLocateSubtabRef.current = { stage: "pendingSample", subtab: "ready" };
            setActivePendingSampleSubTab("ready");
          } else if (key === "pendingPrice") {
            const row = (cols.pendingPrice || []).find((r) => r?.id === handle);
            const subtab = row?.stage === "quote_rejected" ? "rejected" : needsCountryReview(row) ? "country" : row?.budgetReview?.overBudget ? "overBudget" : "pending";
            if (subtab === "country") setCountryTab(row.countryReview);
            executionLocateSubtabRef.current = { stage: "pendingPrice", subtab };
            setActivePendingPriceSubTab(subtab);
          } else if (key === "pendingDraft" || key === "pendingDraftScript" || key === "pendingDraftVideo") {
            const row =
              (key === "pendingDraft"
                ? cols.pendingDraft
                : key === "pendingDraftScript"
                ? cols.pendingDraftScript
                : cols.pendingDraftVideo || []
              ).find((r) => r?.id === handle);
            const subtab =
              row?.stage === "video_review" || row?.stage === "pending_video"
                ? "video"
                : "script";
            executionLocateSubtabRef.current = { stage: "pendingDraft", subtab };
            setActivePendingDraftSubTab(subtab);
          }
          break;
        }
      }
      if (!targetStage) {
        const analyzedRow = analyzedCandidatesItems.find((row) => row?.id === handle);
        if (analyzedRow) {
          targetStage = "analyzed";
          const ir = analyzedRow?.matchAnalysis?.isRecommended;
          const subtab =
            ir === true || ((ir == null || ir === undefined) && analyzedRow?.shouldContact)
              ? "recommended"
              : "notRecommended";
          executionLocateSubtabRef.current = { stage: "analyzed", subtab };
          setActiveAnalyzedSubTab(subtab);
        }
      }

      pendingFocusExecutionUsernameRef.current = handle;
      if (targetStage) {
        setActiveExecutionStage(targetStage);
        return {
          found: true,
          scope: targetStage === "analyzed" ? "analyzed" : "execution",
          stage: targetStage,
        };
      } else if (cid) {
        return locateExecutionInfluencer(handle, cid);
      } else {
        pendingFocusExecutionUsernameRef.current = null;
        setHighlightExecutionUsername(null);
        return { found: false, reason: "noCampaign" };
      }
    },
    [executionStatus, analyzedCandidatesItems, resolvedCampaignId, locateExecutionInfluencer]
  );

  const searchPendingPriceInfluencer = React.useCallback(async () => {
    const query = pendingPriceSearchQuery.trim().replace(/^@/, "");
    if (!query) {
      setPendingPriceSearchMessage("请输入卡片上显示的用户名");
      pendingPriceSearchInputRef.current?.focus();
      return;
    }

    setPendingPriceSearchBusy(true);
    setPendingPriceSearchMessage("");
    const normalizedQuery = query.toLowerCase();
    const loadedItems = executionStatus?.columns?.pendingPrice || [];
    const { pendingReviewItems: loadedPendingItems } =
      partitionPendingPriceItems(loadedItems);
    const loadedMatches = loadedPendingItems.filter((item) =>
      String(item?.id || "").toLowerCase().includes(normalizedQuery)
    );

    try {
      let matches = loadedMatches;
      if (!matches.length && resolvedCampaignId) {
        const q = new URLSearchParams({
          stage: "pendingPrice",
          limit: "50",
          username: query,
        });
        const response = await fetch(
          `/api/campaigns/${resolvedCampaignId}/execution-status?${q.toString()}`,
          { cache: "no-store" }
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.success) {
          throw new Error(data.error || "搜索失败");
        }
        matches = partitionPendingPriceItems(data.columns?.pendingPrice || [])
          .pendingReviewItems;
        if (matches.length) {
          setExecutionStatus((prev) =>
            mergeExecutionStatusPage(prev, data, "pendingPrice", true)
          );
        }
      }

      // 待审核价格里没有该红人：退化为跨 tab 全局定位（执行进度各阶段 + 已分析）
      if (!matches.length) {
        if (!resolvedCampaignId) {
          setPendingPriceSearchMessage(`未找到“${query}”`);
          return;
        }
        const result = await focusExecutionInfluencer(query);
        if (result?.found) {
          setPendingPriceSearchMessage(
            result.stage === "pendingPrice"
              ? "已定位"
              : `不在「${EXECUTION_STAGE_TITLES.pendingPrice}」，已定位到「${
                  EXECUTION_STAGE_TITLES[result.stage] || result.stage
                }」`
          );
          return;
        }
        if (result?.reason === "error") {
          setPendingPriceSearchMessage(result.message || "定位失败");
          return;
        }
        if (result?.reason === "notFound") {
          setPendingPriceSearchMessage(
            `未找到“${query}”（已检索执行进度与已分析列表）`
          );
          return;
        }
        setPendingPriceSearchMessage(`未找到“${query}”`);
        return;
      }

      const target = matches[0];
      const handle = String(target.id || "").replace(/^@/, "");
      setActiveExecutionStage("pendingPrice");
      setActivePendingPriceSubTab("pending");
      setHighlightExecutionUsername(handle);
      pendingFocusExecutionUsernameRef.current = handle;
      window.setTimeout(() => setHighlightExecutionUsername(null), 2500);
      setPendingPriceSearchMessage(
        matches.length > 1
          ? `找到 ${matches.length} 位，已定位第一位`
          : "已定位"
      );
    } catch (error) {
      setPendingPriceSearchMessage(error.message || "搜索失败");
    } finally {
      setPendingPriceSearchBusy(false);
    }
  }, [
    pendingPriceSearchQuery,
    executionStatus,
    resolvedCampaignId,
    mergeExecutionStatusPage,
    focusExecutionInfluencer,
  ]);

  React.useEffect(() => {
    if (!pendingPriceSearchOpen) return;
    pendingPriceSearchInputRef.current?.focus();
  }, [pendingPriceSearchOpen]);

  React.useEffect(() => {
    if (
      activeExecutionStage === "pendingPrice" &&
      activePendingPriceSubTab === "pending"
    ) {
      return;
    }
    setPendingPriceSearchOpen(false);
    setPendingPriceSearchQuery("");
    setPendingPriceSearchMessage("");
  }, [activeExecutionStage, activePendingPriceSubTab]);

  const loadExecutionStatusPage = useCallback(
    async (
      stageKey,
      {
        append = false,
        campaignId = resolvedCampaignId,
        quiet = false,
        subTab = null,
      } = {}
    ) => {
      const cid = campaignId;
      if (!cid || stageKey === "analyzed") return;
      if (append && executionPagingInFlightRef.current) return;
      const pageKey =
        subTab && stageKey === "pendingDraft" ? `${stageKey}:${subTab}` : stageKey;
      const requestKey = `${cid}:${pageKey}`;
      const boundSessionId = executionCampaignSessionRef.current;
      const pending = executionRequestRef.current.get(requestKey);
      if (quiet && pending) return;
      const cachedStatus = executionCacheRef.current.get(cid)?.data;
      const currentStatus = executionStatus?.campaignId === cid ? executionStatus : cachedStatus;
      const cursor = append
        ? currentStatus?.page?.nextCursorByStage?.[pageKey] || null
        : null;
      if (append && !cursor) return;
      if (!append) pending?.controller.abort();
      const controller = new AbortController();
      const requestId = ++executionRequestSequenceRef.current;
      executionRequestRef.current.set(requestKey, { controller, requestId });
      if (append) executionPagingInFlightRef.current = true;
      try {
        if (append) setExecutionLoadingMore(true);
        else if (!quiet) setExecutionLoading(true);
        if (!quiet) setExecutionError(null);
        const q = new URLSearchParams({
          stage: stageKey,
          limit: "40",
        });
        if (subTab && stageKey === "pendingDraft") q.set("subTab", subTab);
        if (cursor) q.set("cursor", cursor);
        const res = await fetch(`/api/campaigns/${cid}/execution-status?${q.toString()}`, {
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (!data.success) throw new Error(data.error || "获取执行进度失败");
        const activeRequest = executionRequestRef.current.get(requestKey);
        if (
          activeRequest?.requestId !== requestId ||
          resolvedCampaignIdRef.current !== cid ||
          executionCampaignSessionRef.current !== boundSessionId ||
          String(data.campaignId) !== String(cid)
        ) return;
        if (!executionLocateStageRef.current && !pendingFocusExecutionUsernameRef.current) {
          rememberExecutionListScroll(null, true);
        }
        setExecutionStatus((prev) => {
          const next = mergeExecutionStatusPage(prev, data, stageKey, append, subTab);
          const previousCache = executionCacheRef.current.get(cid);
          executionCacheRef.current.set(cid, {
            data: next,
            fetchedAtByStage: {
              ...(previousCache?.fetchedAtByStage || {}),
              [pageKey]: Date.now(),
            },
          });
          return next;
        });
      } catch (e) {
        if (e?.name === "AbortError") return;
        if (resolvedCampaignIdRef.current !== cid ||
          executionRequestRef.current.get(requestKey)?.requestId !== requestId) return;
        console.error("[HomePage] 获取执行进度失败:", e);
        if (!quiet) setExecutionError(e.message || "获取执行进度失败");
      } finally {
        const activeRequest = executionRequestRef.current.get(requestKey);
        if (activeRequest?.requestId !== requestId) return;
        executionRequestRef.current.delete(requestKey);
        if (append) {
          setExecutionLoadingMore(false);
          executionPagingInFlightRef.current = false;
        } else if (!quiet && resolvedCampaignIdRef.current === cid) {
          setExecutionLoading(false);
        }
      }
    },
    [resolvedCampaignId, executionStatus, mergeExecutionStatusPage, rememberExecutionListScroll]
  );

  useEffect(() => {
    resolvedCampaignIdRef.current = resolvedCampaignId;
    if (!sessionSwitchingRef.current) {
      executionCampaignSessionRef.current = currentSessionId;
    }
  }, [resolvedCampaignId, currentSessionId]);

  // 评论数据分析：随 campaign 切换拉取一次（只读，缺失时不显示）
  useEffect(() => {
    if (!resolvedCampaignId) {
      setCommentAnalysisMap({});
      return;
    }
    const cid = resolvedCampaignId;
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/campaigns/${cid}/comment-analysis`, {
          signal: controller.signal,
          cache: "no-store",
        });
        const data = await res.json().catch(() => ({}));
        if (controller.signal.aborted || resolvedCampaignIdRef.current !== cid) return;
        if (!res.ok || !data?.success) return;
        const map = {};
        for (const [platform, byUser] of Object.entries(data.analyses || {})) {
          for (const [name, analysis] of Object.entries(byUser || {})) {
            map[`${platform}:${String(name).toLowerCase()}`] = analysis;
          }
        }
        setCommentAnalysisMap(map);
      } catch (e) {
        if (e?.name !== "AbortError") {
          console.warn("[HomePage] 获取评论数据分析失败:", e?.message || e);
        }
      }
    })();
    return () => controller.abort();
  }, [resolvedCampaignId]);

  useEffect(() => {
    if (!resolvedCampaignId) return;
    executionStageByCampaignRef.current.set(resolvedCampaignId, activeExecutionStage);
  }, [resolvedCampaignId, activeExecutionStage]);

  useEffect(() => {
    if (binComputerView !== "overview") return undefined;

    let cancelled = false;
    let retryTimer = null;
    let highlightTimer = null;
    let attempts = 0;
    let lastHandle = null;
    const startedAt = Date.now();

    const tryScroll = () => {
      if (cancelled) return;
      const handle = pendingFocusExecutionUsernameRef.current;
      if (!handle) return; // 无待定位红人：停止重试
      if (handle !== lastHandle) {
        lastHandle = handle;
        attempts = 0;
      }
      const el = document.getElementById(`execution-row-${handle}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        pendingFocusExecutionUsernameRef.current = null;
        setExecutionLocateState(null);
        highlightTimer = window.setTimeout(() => setHighlightExecutionUsername(null), 2500);
        return;
      }
      // 定位/翻页进行中不消耗重试次数；整体最多等待 30 秒
      if (executionLocateAbortRef.current == null) {
        attempts += 1;
      }
      if (attempts > 100 || Date.now() - startedAt > 30000) {
        // 未能在时限内渲染：放弃并清除高亮
        pendingFocusExecutionUsernameRef.current = null;
        setHighlightExecutionUsername(null);
        return;
      }
      retryTimer = window.setTimeout(tryScroll, 200);
    };

    retryTimer = window.setTimeout(tryScroll, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      if (highlightTimer) window.clearTimeout(highlightTimer);
    };
  }, [
    activeExecutionStage,
    binComputerView,
    executionStatus,
    analyzedCandidatesItems,
    highlightExecutionUsername,
  ]);

  useEffect(() => {
    const locate = executionLocateSubtabRef.current;
    if (activeExecutionStage === "analyzed") {
      if (locate?.stage === "analyzed") {
        executionLocateSubtabRef.current = null;
      } else {
        setActiveAnalyzedSubTab("recommended");
      }
    } else if (activeExecutionStage === "pendingPrice") {
      if (locate?.stage === "pendingPrice") {
        executionLocateSubtabRef.current = null;
      } else {
        setActivePendingPriceSubTab("pending");
      }
    } else if (activeExecutionStage === "pendingSample") {
      if (locate?.stage === "pendingSample") {
        executionLocateSubtabRef.current = null;
      } else {
        setActivePendingSampleSubTab("confirmInfo");
      }
    } else if (activeExecutionStage === "pendingDraft") {
      if (locate?.stage === "pendingDraft") {
        executionLocateSubtabRef.current = null;
      } else {
        setActivePendingDraftSubTab("script");
      }
    }
  }, [activeExecutionStage]);

  useEffect(() => {
    if (!resolvedCampaignId || !isExecutionPhaseGlobal) return;
    if (activeExecutionStage === "analyzed" || executionError) return;
    if (executionLocateStageRef.current === activeExecutionStage) return;
    const cachedPages = executionCacheRef.current.get(resolvedCampaignId)?.fetchedAtByStage;
    const needsFirstPage = (pageKey, loaded, total) =>
      !cachedPages?.[pageKey] && loaded === 0 && total > 0 &&
      !executionRequestRef.current.has(`${resolvedCampaignId}:${pageKey}`);
    const total = executionStatus?.totalByStage?.[activeExecutionStage] ?? 0;
    const loaded =
      activeExecutionStage === "pendingSample"
        ? (executionStatus?.columns?.pendingShippingAddress?.length ?? 0) +
          (executionStatus?.columns?.pendingSample?.length ?? 0)
        : executionStatus?.columns?.[activeExecutionStage]?.length ?? 0;
    if (activeExecutionStage !== "pendingDraft" && !executionLoading &&
      needsFirstPage(activeExecutionStage, loaded, total)) {
      void loadExecutionStatusPage(activeExecutionStage);
    }
    if (activeExecutionStage === "pendingDraft" && !executionLoading) {
      for (const subTab of ["script", "video"]) {
        const colKey = subTab === "script" ? "pendingDraftScript" : "pendingDraftVideo";
        const subTotal = executionStatus?.totalByStage?.[colKey] ?? 0;
        const subLoaded = executionStatus?.columns?.[colKey]?.length ?? 0;
        if (needsFirstPage(`pendingDraft:${subTab}`, subLoaded, subTotal)) {
          void loadExecutionStatusPage("pendingDraft", { subTab });
        }
      }
    }
  }, [
    activeExecutionStage,
    resolvedCampaignId,
    isExecutionPhaseGlobal,
    executionStatus,
    executionLoading,
    executionError,
    loadExecutionStatusPage,
  ]);

  // 当前阶段首屏完成后，并行低优先级预取其余 execution 阶段首屏。
  // 顺序按日常使用优先：待审核价格 → 待寄样 → 待审核草稿 → 已发布视频 → 待红人报价；
  // 并行发起，避免每个 stage 串行等一个完整请求（几万行 campaign 下单个请求数秒）。
  useEffect(() => {
    const cid = resolvedCampaignId;
    if (!cid || !isExecutionPhaseGlobal || executionLoading) return undefined;
    const cached = executionCacheRef.current.get(cid);
    const cachedStatus = cached?.data;
    const pendingStages = [
      { stage: "pendingPrice" },
      { stage: "pendingSample" },
      { stage: "pendingDraft", subTab: "script" },
      { stage: "pendingDraft", subTab: "video" },
      { stage: "published" },
      { stage: "contacted" },
    ].filter(({ stage, subTab }) => {
      const colKey =
        stage === "pendingDraft" && subTab
          ? subTab === "script"
            ? "pendingDraftScript"
            : "pendingDraftVideo"
          : stage;
      const totalKey =
        stage === "pendingDraft" && subTab
          ? subTab === "script"
            ? "pendingDraftScript"
            : "pendingDraftVideo"
          : stage;
      const pageKey = subTab ? `${stage}:${subTab}` : stage;
      const loaded =
        stage === "pendingSample"
          ? (cachedStatus?.columns?.pendingShippingAddress?.length || 0) +
            (cachedStatus?.columns?.pendingSample?.length || 0)
          : cachedStatus?.columns?.[colKey]?.length || 0;
      return (
        stage !== activeExecutionStage &&
        !cached?.fetchedAtByStage?.[pageKey] &&
        loaded === 0 &&
        (cachedStatus?.totalByStage?.[totalKey] || 0) > 0 &&
        // 已在该 stage 的请求在途时不重复发起（并行预取下会同时有多个在途请求）
        !executionRequestRef.current.has(`${cid}:${pageKey}`)
      );
    });
    if (pendingStages.length === 0) return undefined;
    const timer = window.setTimeout(() => {
      for (const { stage, subTab } of pendingStages) {
        void loadExecutionStatusPage(stage, { campaignId: cid, quiet: true, subTab });
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [
    resolvedCampaignId,
    isExecutionPhaseGlobal,
    activeExecutionStage,
    executionStatus,
    executionLoading,
    loadExecutionStatusPage,
  ]);

  useEffect(() => {
    if (activePendingPriceSubTab !== "rejected") return;
    const rejectedCount =
      executionStatus?.totalByStage?.pendingPriceRejected ??
      (executionStatus?.columns?.pendingPrice || []).filter(
        (item) => item?.stage === "quote_rejected"
      ).length;
    if (rejectedCount === 0) setActivePendingPriceSubTab("pending");
  }, [activePendingPriceSubTab, executionStatus]);

  useEffect(() => {
    setAnalyzedCandidatesItems([]);
    setAnalyzedCandidatesNextBeforeId(null);
    setAnalyzedCandidatesError(null);
    setAnalyzedCandidatesReadyCampaignId(null);
    setAnalyzedCandidatesTotal(null);
    setAnalyzedDbRecommendedCount(null);
    setAnalyzedDbNotRecommendedCount(null);
    setAnalyzedCandidatesLoading(false);
    setAnalyzedCandidatesLoadingMore(false);
    setAnalyzedExcludedItems([]);
    setAnalyzedExcludedNextId(null);
    setAnalyzedExcludedTotal(null);
    setAnalyzedExcludedLoading(false);
    setAnalyzedExcludedLoadingMore(false);
    setAnalyzedExcludedError(null);
    setAnalyzedExcludedReadyCampaignId(null);
  }, [resolvedCampaignId]);

  useEffect(() => {
    const cid = resolvedCampaignId;
    if (!cid || activeExecutionStage !== "analyzed") return;
    if (executionLocateStageRef.current === "analyzed") return;
    const cached = analyzedCacheRef.current.get(cid);
    if (!cached) return;
    setAnalyzedCandidatesItems(cached.items || []);
    setAnalyzedCandidatesNextBeforeId(cached.nextBeforeId || null);
    setAnalyzedCandidatesTotal(cached.total ?? null);
    setAnalyzedDbRecommendedCount(cached.recommendedCount ?? null);
    setAnalyzedDbNotRecommendedCount(cached.notRecommendedCount ?? null);
    if (Date.now() - cached.fetchedAt <= EXECUTION_CACHE_TTL_MS) {
      setAnalyzedCandidatesReadyCampaignId(cid);
    }
  }, [resolvedCampaignId, activeExecutionStage]);

  // 执行阶段：预取「已分析」总人数（Tab 数字与数据库一致，无需先点开 Tab）
  useEffect(() => {
    const cid = resolvedCampaignId;
    if (!cid || !isExecutionPhaseGlobal) return;

    let cancelled = false;
    (async () => {
      try {
        const [analyzedRes, excludedRes] = await Promise.all([
          fetch(`/api/campaigns/${cid}/candidates?analyzed=1&countOnly=1`),
          fetch(`/api/campaigns/${cid}/candidates?excluded=1&countOnly=1`),
        ]);
        const [analyzedData, excludedData] = await Promise.all([
          analyzedRes.json().catch(() => ({})),
          excludedRes.json().catch(() => ({})),
        ]);
        if (cancelled) return;
        if (analyzedData.success) {
          if (analyzedData.totalMatchAnalysisCount != null) {
            setAnalyzedCandidatesTotal(Number(analyzedData.totalMatchAnalysisCount));
          }
          if (
            analyzedData.analyzedRecommendedDbCount != null &&
            analyzedData.analyzedNotRecommendedDbCount != null
          ) {
            setAnalyzedDbRecommendedCount(
              Number(analyzedData.analyzedRecommendedDbCount)
            );
            setAnalyzedDbNotRecommendedCount(
              Number(analyzedData.analyzedNotRecommendedDbCount)
            );
          }
        }
        if (excludedData.success && excludedData.excludedCount != null) {
          setAnalyzedExcludedTotal(Number(excludedData.excludedCount));
        }
      } catch {
        /* 静默失败，进入已分析 Tab 后由列表首屏再带 total */
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [resolvedCampaignId, isExecutionPhaseGlobal]);

  useEffect(() => {
    const cid = resolvedCampaignId;
    if (!cid || !isExecutionPhaseGlobal || activeExecutionStage !== "analyzed") return;
    if (analyzedCandidatesReadyCampaignId === cid) return;
    if (executionLocateStageRef.current === "analyzed") return;

    analyzedRequestRef.current?.abort();
    const controller = new AbortController();
    analyzedRequestRef.current = controller;
    let cancelled = false;
    (async () => {
      try {
        setAnalyzedCandidatesLoading(true);
        setAnalyzedCandidatesError(null);
        const res = await fetch(`/api/campaigns/${cid}/candidates?analyzed=1&limit=30`, {
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (resolvedCampaignIdRef.current !== cid) return;
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (!data.success) throw new Error(data.error || "获取已分析候选失败");
        if (cancelled) return;
        const items = Array.isArray(data.data) ? data.data : [];
        setAnalyzedCandidatesItems(items);
        setAnalyzedCandidatesNextBeforeId(
          data.nextBeforeId != null && data.nextBeforeId !== ""
            ? String(data.nextBeforeId)
            : null
        );
        if (data.totalMatchAnalysisCount != null) {
          setAnalyzedCandidatesTotal(Number(data.totalMatchAnalysisCount));
        }
        if (
          data.analyzedRecommendedDbCount != null &&
          data.analyzedNotRecommendedDbCount != null
        ) {
          setAnalyzedDbRecommendedCount(Number(data.analyzedRecommendedDbCount));
          setAnalyzedDbNotRecommendedCount(Number(data.analyzedNotRecommendedDbCount));
        }
        setAnalyzedCandidatesReadyCampaignId(cid);
        analyzedCacheRef.current.set(cid, {
          items,
          nextBeforeId:
            data.nextBeforeId != null && data.nextBeforeId !== ""
              ? String(data.nextBeforeId)
              : null,
          total: data.totalMatchAnalysisCount,
          recommendedCount: data.analyzedRecommendedDbCount,
          notRecommendedCount: data.analyzedNotRecommendedDbCount,
          fetchedAt: Date.now(),
        });
      } catch (e) {
        if (e?.name === "AbortError") return;
        if (!cancelled) {
          console.error("[HomePage] 获取已分析候选失败:", e);
          setAnalyzedCandidatesError(e.message || "获取已分析候选失败");
          setAnalyzedCandidatesReadyCampaignId(cid);
        }
      } finally {
        if (!cancelled) setAnalyzedCandidatesLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    resolvedCampaignId,
    isExecutionPhaseGlobal,
    activeExecutionStage,
    analyzedCandidatesReadyCampaignId,
  ]);

  const loadMoreAnalyzedCandidates = useCallback(async () => {
    const cid = resolvedCampaignId;
    if (!cid || !analyzedCandidatesNextBeforeId) return;
    if (analyzedPagingInFlightRef.current) return;
    analyzedPagingInFlightRef.current = true;
    try {
      setAnalyzedCandidatesLoadingMore(true);
      setAnalyzedCandidatesError(null);
      const q = new URLSearchParams({
        analyzed: "1",
        limit: "30",
        beforeId: String(analyzedCandidatesNextBeforeId),
      });
      const res = await fetch(`/api/campaigns/${cid}/candidates?${q.toString()}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (!data.success) throw new Error(data.error || "加载更多失败");
      if (resolvedCampaignIdRef.current !== cid) return;
      const next = Array.isArray(data.data) ? data.data : [];
      const nextBeforeId =
        data.nextBeforeId != null && data.nextBeforeId !== ""
          ? String(data.nextBeforeId)
          : null;
      setAnalyzedCandidatesItems((prev) => {
        const items = Array.from(
          new Map([...prev, ...next].map((item) => [item?.id, item])).values()
        );
        const cached = analyzedCacheRef.current.get(cid) || {};
        analyzedCacheRef.current.set(cid, {
          ...cached,
          items,
          nextBeforeId,
          fetchedAt: Date.now(),
        });
        return items;
      });
      setAnalyzedCandidatesNextBeforeId(nextBeforeId);
    } catch (e) {
      console.error("[HomePage] 加载更多已分析候选失败:", e);
      setAnalyzedCandidatesError(e.message || "加载更多失败");
    } finally {
      setAnalyzedCandidatesLoadingMore(false);
      analyzedPagingInFlightRef.current = false;
    }
  }, [resolvedCampaignId, analyzedCandidatesNextBeforeId]);

  useEffect(() => {
    if (typeof window === "undefined" || !("IntersectionObserver" in window)) return;
    if (activeExecutionStage !== "analyzed") return;
    if (executionLocateStageRef.current === "analyzed") return;
    if (!analyzedCandidatesNextBeforeId) return;
    const root = executionProgressListRef.current;
    const target = analyzedInfiniteSentinelRef.current;
    if (!root || !target) return;

    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.some((en) => en.isIntersecting);
        if (!hit) return;
        if (analyzedPagingInFlightRef.current) return;
        void loadMoreAnalyzedCandidates();
      },
      { root, rootMargin: "160px 0px 0px 0px", threshold: 0 }
    );
    io.observe(target);
    return () => io.disconnect();
  }, [
    activeExecutionStage,
    analyzedCandidatesNextBeforeId,
    loadMoreAnalyzedCandidates,
    analyzedCandidatesItems.length,
  ]);

  // 「禁止联系」子 Tab 首屏
  useEffect(() => {
    const cid = resolvedCampaignId;
    if (!cid || !isExecutionPhaseGlobal || activeExecutionStage !== "analyzed") return;
    if (activeAnalyzedSubTab !== "excluded") return;
    if (analyzedExcludedReadyCampaignId === cid) return;

    let cancelled = false;
    (async () => {
      try {
        setAnalyzedExcludedLoading(true);
        setAnalyzedExcludedError(null);
        const res = await fetch(`/api/campaigns/${cid}/candidates?excluded=1&limit=30`, {
          cache: "no-store",
        });
        const data = await res.json().catch(() => ({}));
        if (resolvedCampaignIdRef.current !== cid) return;
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (!data.success) throw new Error(data.error || "获取禁止联系候选失败");
        if (cancelled) return;
        const items = Array.isArray(data.data) ? data.data : [];
        const nextBeforeId =
          data.nextBeforeId != null && data.nextBeforeId !== ""
            ? String(data.nextBeforeId)
            : null;
        setAnalyzedExcludedItems(items);
        setAnalyzedExcludedNextId(nextBeforeId);
        if (data.excludedCount != null) {
          setAnalyzedExcludedTotal(Number(data.excludedCount));
        }
        setAnalyzedExcludedReadyCampaignId(cid);
      } catch (e) {
        if (!cancelled) {
          console.error("[HomePage] 获取禁止联系候选失败:", e);
          setAnalyzedExcludedError(e.message || "获取禁止联系候选失败");
          setAnalyzedExcludedReadyCampaignId(cid);
        }
      } finally {
        if (!cancelled) setAnalyzedExcludedLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    resolvedCampaignId,
    isExecutionPhaseGlobal,
    activeExecutionStage,
    activeAnalyzedSubTab,
    analyzedExcludedReadyCampaignId,
  ]);

  const loadMoreAnalyzedExcluded = useCallback(async () => {
    const cid = resolvedCampaignId;
    if (!cid || !analyzedExcludedNextId) return;
    if (analyzedExcludedPagingInFlightRef.current) return;
    analyzedExcludedPagingInFlightRef.current = true;
    try {
      setAnalyzedExcludedLoadingMore(true);
      setAnalyzedExcludedError(null);
      const q = new URLSearchParams({
        excluded: "1",
        limit: "30",
        beforeId: String(analyzedExcludedNextId),
      });
      const res = await fetch(`/api/campaigns/${cid}/candidates?${q.toString()}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (!data.success) throw new Error(data.error || "加载更多失败");
      if (resolvedCampaignIdRef.current !== cid) return;
      const next = Array.isArray(data.data) ? data.data : [];
      const nextBeforeId =
        data.nextBeforeId != null && data.nextBeforeId !== ""
          ? String(data.nextBeforeId)
          : null;
      setAnalyzedExcludedItems((prev) => {
        const items = Array.from(
          new Map([...prev, ...next].map((item) => [item?.id, item])).values()
        );
        return items;
      });
      setAnalyzedExcludedNextId(nextBeforeId);
    } catch (e) {
      console.error("[HomePage] 加载更多禁止联系候选失败:", e);
      setAnalyzedExcludedError(e.message || "加载更多失败");
    } finally {
      setAnalyzedExcludedLoadingMore(false);
      analyzedExcludedPagingInFlightRef.current = false;
    }
  }, [resolvedCampaignId, analyzedExcludedNextId]);

  useEffect(() => {
    if (typeof window === "undefined" || !("IntersectionObserver" in window)) return;
    if (activeExecutionStage !== "analyzed" || activeAnalyzedSubTab !== "excluded") return;
    if (!analyzedExcludedNextId) return;
    const root = executionProgressListRef.current;
    const target = analyzedExcludedInfiniteSentinelRef.current;
    if (!root || !target) return;

    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.some((en) => en.isIntersecting);
        if (!hit) return;
        if (analyzedExcludedPagingInFlightRef.current) return;
        void loadMoreAnalyzedExcluded();
      },
      { root, rootMargin: "160px 0px 0px 0px", threshold: 0 }
    );
    io.observe(target);
    return () => io.disconnect();
  }, [
    activeExecutionStage,
    activeAnalyzedSubTab,
    analyzedExcludedNextId,
    loadMoreAnalyzedExcluded,
    analyzedExcludedItems.length,
  ]);

  useEffect(() => {
    if (typeof window === "undefined" || !("IntersectionObserver" in window)) return;
    if (activeExecutionStage === "analyzed") return;
    if (executionLocateStageRef.current === activeExecutionStage) return;
    if (!executionStatus?.campaignId) return;
    const pendingDraftSubTab =
      activeExecutionStage === "pendingDraft" ? activePendingDraftSubTab : null;
    const colKey =
      pendingDraftSubTab
        ? pendingDraftSubTab === "script"
          ? "pendingDraftScript"
          : "pendingDraftVideo"
        : activeExecutionStage;
    const totalKey =
      pendingDraftSubTab
        ? pendingDraftSubTab === "script"
          ? "pendingDraftScript"
          : "pendingDraftVideo"
        : activeExecutionStage;
    const loaded = executionStatus?.columns?.[colKey]?.length || 0;
    const total = executionStatus?.totalByStage?.[totalKey] || 0;
    if (loaded <= 0 || loaded >= total) return;
    const root = executionProgressListRef.current;
    const target = executionInfiniteSentinelRef.current;
    if (!root || !target) return;

    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.some((en) => en.isIntersecting);
        if (!hit) return;
        if (executionPagingInFlightRef.current) return;
        void loadExecutionStatusPage(activeExecutionStage, {
          append: true,
          subTab: pendingDraftSubTab,
        });
      },
      { root, rootMargin: "160px 0px 0px 0px", threshold: 0 }
    );
    io.observe(target);
    return () => io.disconnect();
  }, [
    activeExecutionStage,
    activePendingDraftSubTab,
    executionStatus,
    loadExecutionStatusPage,
  ]);

  // 已发布 campaign：订阅工作实况 SSE（与红人画像阶段 /api/chat 相同：thinking + screenshot）
  useEffect(() => {
    if (typeof window === "undefined") return;

    if (!isExecutionPhaseGlobal || !currentSessionId) {
      if (workLiveEventSourceRef.current) {
        workLiveEventSourceRef.current.close();
        workLiveEventSourceRef.current = null;
      }
      setKeywordWorkNotes([]);
      return;
    }

    const boundSessionId = currentSessionId;
    const boundCampaignId = resolvedCampaignId;
    const url = `/api/sessions/${boundSessionId}/work-live`;
    const es = new EventSource(url);
    workLiveEventSourceRef.current = es;

    let pendingThinking = null;
    let flushTimer = null;

    const applyThinking = (d) => {
      setWorkLiveThinking((prev) =>
        patchWorkLiveThinkingState(prev, (currentThinking) => ({
          ...currentThinking,
          ...d,
          browserSteps:
            d.browserSteps !== undefined
              ? d.browserSteps
              : currentThinking.browserSteps || [],
          screenshots:
            d.screenshots !== undefined
              ? d.screenshots
              : currentThinking.screenshots || [],
          influencerAnalyses:
            d.influencerAnalyses !== undefined
              ? Array.isArray(d.influencerAnalyses)
                ? d.influencerAnalyses.slice(-1)
                : d.influencerAnalyses
              : Array.isArray(currentThinking.influencerAnalyses)
                ? currentThinking.influencerAnalyses.slice(-1)
                : currentThinking.influencerAnalyses || [],
          workNotes:
            d.workNotes !== undefined
              ? d.workNotes
              : currentThinking.workNotes || [],
        }))
      );

      if (binComputerViewRef.current !== "live") {
        setWorkLiveUnreadCount((c) => Math.min(c + 1, 99));
      }
      if (
        binComputerViewRef.current !== "overview" && !workLiveAutoSwitchedRef.current &&
        !workLiveUserPinnedNonLiveRef.current
      ) {
        setBinComputerView("live");
        setWorkLiveUnreadCount(0);
        workLiveAutoSwitchedRef.current = true;
      }
    };

    const scheduleThinkingFlush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        if (pendingThinking) {
          const current = pendingThinking;
          pendingThinking = null;
          applyThinking(current);
        }
      }, 1200);
    };

    es.addEventListener("message", (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.type === "ready" || data.type === "heartbeat") return;

        if (data.type === "thinking") {
          pendingThinking = data.data || {};
          scheduleThinkingFlush();
        } else if (data.type === "work_note_keyword_summary" && data.data) {
          if (
            !showKeywordWorkNotes ||
            keywordWorkNotesSessionRef.current !== boundSessionId ||
            (boundCampaignId &&
              keywordWorkNotesCampaignRef.current !== boundCampaignId)
          ) {
            return;
          }
          const note = data.data;
          setKeywordWorkNotes((prev) => {
            if (
              keywordWorkNotesSessionRef.current !== boundSessionId ||
              (boundCampaignId &&
                keywordWorkNotesCampaignRef.current !== boundCampaignId)
            ) {
              return prev;
            }
            return mergeKeywordWorkNotesList(prev, [note]);
          });
          setWorkLiveThinking((prev) =>
            patchWorkLiveThinkingState(prev, (currentThinking) => {
              const existing = Array.isArray(currentThinking.workNotes)
                ? currentThinking.workNotes
                : [];
              const merged = [...existing];
              const key = workNoteMergeKey(note);
              const foundIdx = merged.findIndex((x) => workNoteMergeKey(x) === key);
              if (foundIdx >= 0) {
                merged[foundIdx] = { ...merged[foundIdx], ...note };
              } else {
                merged.push(note);
              }
              merged.sort(
                (a, b) =>
                  new Date(a?.time || 0).getTime() - new Date(b?.time || 0).getTime()
              );
              return {
                ...currentThinking,
                workNotes: merged.slice(-60),
              };
            })
          );
        } else if (data.type === "screenshot" && data.data) {
          const newShot = data.data;
          setWorkLiveThinking((prev) =>
            patchWorkLiveThinkingState(prev, (currentThinking) => {
              const existing = Array.isArray(currentThinking.screenshots)
                ? currentThinking.screenshots
                : [];
              return {
                ...currentThinking,
                screenshots: [...existing, newShot].slice(-60),
              };
            })
          );
          applyThinking({});
        }
      } catch {
        // ignore malformed SSE payloads
      }
    });

    es.onerror = () => {
      try {
        es.close();
      } catch {
        // ignore
      }
      if (workLiveEventSourceRef.current === es) {
        workLiveEventSourceRef.current = null;
      }
    };

    return () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      try {
        es.close();
      } catch {
        // ignore
      }
      if (workLiveEventSourceRef.current === es) {
        workLiveEventSourceRef.current = null;
      }
    };
  }, [isExecutionPhaseGlobal, currentSessionId, resolvedCampaignId, showKeywordWorkNotes]);

  // 执行阶段：工作实况数据独立存放，不写入聊天 messages，避免空 assistant 占位导致孤立头像
  useEffect(() => {
    if (!isExecutionPhaseGlobal || !currentSessionId) {
      setWorkLiveThinking({ ...EMPTY_WORK_LIVE_THINKING });
      return;
    }
    setWorkLiveThinking({ ...EMPTY_WORK_LIVE_THINKING });
  }, [isExecutionPhaseGlobal, currentSessionId]);

  useEffect(() => {
    loadingRef.current = loading;
  }, [loading]);

  // 已发布会话：60s 轮询服务端消息（页面隐藏 / 流式对话时暂停）
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!mounted || !isExecutionPhaseGlobal || !currentSessionId || loading) return;

    const sessionId = currentSessionId;
    let cancelled = false;
    let intervalId = null;

    const pollSessionMessages = async () => {
      if (
        cancelled ||
        loadingRef.current ||
        activeChatSessionIdsRef.current.has(sessionId)
      ) return;
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}`,
          { credentials: "include" }
        );
        const data = await res.json().catch(() => ({}));
        if (cancelled || !res.ok || !data.success) return;
        const remote = data.session?.messages;
        if (!Array.isArray(remote)) return;
        if (messagesBoundSessionIdRef.current !== sessionId) return;
        const sessionCreatedAt = currentSessionCreatedAtRef.current;
        setMessages((prev) => {
          if (messagesBoundSessionIdRef.current !== sessionId) return prev;
          return stripNonChatMessages(
            mergeSessionMessages(prev, remote, {
              sessionCreatedAt: sessionCreatedAt || undefined,
            })
          );
        });
      } catch (e) {
        console.warn("[HomePage] 轮询会话消息失败:", e);
      }
    };

    const stopPolling = () => {
      if (intervalId != null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const startPolling = () => {
      stopPolling();
      pollSessionMessages();
      intervalId = setInterval(pollSessionMessages, SESSION_MESSAGES_POLL_MS);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        startPolling();
      } else {
        stopPolling();
      }
    };

    if (document.visibilityState === "visible") {
      startPolling();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      stopPolling();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [mounted, isExecutionPhaseGlobal, currentSessionId, loading]);

  const handleBinComputerViewChange = (nextView, manual = true) => {
    setBinComputerView(nextView);
    if (nextView === "live") {
      setWorkLiveUnreadCount(0);
      // 用户主动打开工作实况后，允许后续新一轮继续自动切换
      if (manual) {
        workLiveUserPinnedNonLiveRef.current = false;
      }
    } else if (manual) {
      // 用户手动切到执行总览/工作笔记：本轮不再强制自动切换到工作实况
      workLiveUserPinnedNonLiveRef.current = true;
    }
  };

  // 加载 Campaign 会话列表（草稿 + 已发布）；成功时返回最新列表供删除后切换会话等逻辑使用
  const loadCampaignSessions = async ({ silent = false } = {}) => {
    const fail = { ok: false, drafts: [], published: [] };
    try {
      if (!silent) {
        setLoadingSessions(true);
        setSessionsError(null);
      }

      // 1）加载草稿
      const draftResponse = await fetch('/api/sessions?status=draft&limit=50', {
        credentials: 'include',
      });
      if (draftResponse.status === 401) {
        setCampaignSessions([]);
        setPublishedSessions([]);
        setAuthUser(null);
        setCurrentSessionId(null);
        try {
          if (typeof window !== "undefined") {
            removeTabItem(STORAGE_KEY_CURRENT_SESSION_ID);
          }
        } catch (_) {
          /* ignore */
        }
        if (!silent) setLoadingSessions(false);
        return { ...fail, loggedOut: true };
      }
      if (!draftResponse.ok) {
        const errorData = await draftResponse.json().catch(() => ({}));
        throw new Error(errorData.error || `HTTP ${draftResponse.status}: ${draftResponse.statusText}`);
      }
      const draftData = await draftResponse.json();

      // 2）加载已发布（出错不影响草稿展示）
      let publishedData = { success: false, sessions: [] };
      try {
        const publishedResponse = await fetch('/api/sessions?status=published&limit=50', {
          credentials: 'include',
        });
        if (publishedResponse.ok) {
          publishedData = await publishedResponse.json();
        }
      } catch (e) {
        console.warn('[HomePage] 加载已发布会话失败（忽略，仅影响「已发布 Campaign」区块）:', e);
      }

      if (draftData.success) {
        const drafts = draftData.sessions || [];
        const published = publishedData.success ? (publishedData.sessions || []) : [];
        setCampaignSessions(drafts);
        if (publishedData.success) setPublishedSessions(published);
        if (!silent) setLoadingSessions(false);
        return { ok: true, drafts, published };
      }
        // 如果是表不存在的错误，显示更友好的提示
        if (draftData.code === 'TABLE_NOT_EXISTS') {
          throw new Error('数据库表未创建，请先执行创建表的 SQL');
        }
        throw new Error(draftData.error || '获取草稿列表失败');
    } catch (error) {
      console.error('[HomePage] 加载会话列表失败:', error);
      if (!silent) {
        setSessionsError(error.message || '加载失败，请检查数据库连接');
        setCampaignSessions([]);
        setPublishedSessions([]);
      }
      if (!silent) setLoadingSessions(false);
      return fail;
    }
  };

  // 登录态（HttpOnly Cookie）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/auth/me", { credentials: "include" });
        const d = await r.json().catch(() => ({}));
        if (!cancelled && d.success && d.user) setAuthUser(d.user);
      } catch {
        /* ignore */
      }
      if (!cancelled) setAuthChecked(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!authChecked) return;
    loadCampaignSessions();
  }, [authChecked]);

  // 已登录后：若 localStorage 恢复的会话不属于当前账号（或已删除），清空以免沿用他人会话 id / 超长 messages 导致创建会话失败
  useEffect(() => {
    if (!authChecked || !authUser || !currentSessionId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/sessions/${currentSessionId}`, { credentials: "include" });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (
          loadingRef.current ||
          activeChatSessionIdsRef.current.has(currentSessionId)
        ) return;
        if (
          chatDraftRef.current?.sessionId === currentSessionId ||
          chatDraftsBySessionRef.current.has(currentSessionId)
        ) return;
        if (res.ok && data.success && data.session) {
          const serverMessages = Array.isArray(data.session.messages)
            ? data.session.messages
            : cloneWelcomeMessages();
          const sessionCreatedAt = data.session.createdAt || null;
          const normalized = normalizeLoadedSessionMessages(
            serverMessages.length > 0 ? serverMessages : cloneWelcomeMessages(),
            sessionCreatedAt,
            data.session.title || null
          );
          setMessages(normalized);
          messagesBoundSessionIdRef.current = currentSessionId;
          currentSessionCreatedAtRef.current = sessionCreatedAt;
          forceScrollToBottomRef.current = true;
          shouldAutoScrollRef.current = true;
          setWorkLiveThinking({ ...EMPTY_WORK_LIVE_THINKING });
          if (data.session.context && typeof data.session.context === "object") {
            setContext(data.session.context);
            rememberSessionPersistBaseline(
              sessionPersistSnapshotRef,
              currentSessionId,
              normalized,
              data.session.context
            );
          } else {
            rememberSessionPersistBaseline(
              sessionPersistSnapshotRef,
              currentSessionId,
              normalized,
              { workflowState: "idle" }
            );
          }
          return;
        }
        clearChatPersistenceKeys();
        messagesBoundSessionIdRef.current = null;
        setCurrentSessionId(null);
        setMessages(cloneWelcomeMessages());
        setContext({ workflowState: "idle" });
      } catch {
        if (cancelled) return;
        clearChatPersistenceKeys();
        messagesBoundSessionIdRef.current = null;
        setCurrentSessionId(null);
        setMessages(cloneWelcomeMessages());
        setContext({ workflowState: "idle" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authChecked, authUser, currentSessionId]);

  // 客户端挂载后从 sessionStorage（标签页级）恢复数据，并加载草稿列表
  useEffect(() => {
    setMounted(true);

    if (typeof window !== "undefined") {
      migrateLegacyLocalStorageToTabOnce();
      clearLegacyLocalChatPersistence();

      const savedVersion = readTabItem(STORAGE_KEY_VERSION);
      
      // 如果版本不匹配，清除旧数据；v2.3 起 messages/context 按 session 分桶，不再恢复全局 messages
      if (savedVersion !== MESSAGE_VERSION) {
        console.log(`[HomePage] 消息版本不匹配 (${savedVersion} → ${MESSAGE_VERSION})，清除旧 tab 缓存`);
        try {
          clearTabChatPersistence();
          clearLegacyLocalChatPersistence();
          writeTabItem(STORAGE_KEY_VERSION, MESSAGE_VERSION);
        } catch (error) {
          console.error('[HomePage] 清除 tab 存储失败:', error);
        }
        messagesBoundSessionIdRef.current = null;
        setMessages(defaultMessage);
        setContext({ workflowState: "idle" });
      } else {
        migrateGlobalTabMessagesToSessionScopedOnce();
      }

      try {
        const raw = readTabItem(STORAGE_KEY_CURRENT_SESSION_ID);
        if (raw) {
          const sid = String(raw).trim();
          if (sid.length > 0 && sid.length <= 128) {
            setCurrentSessionId(sid);
            // 仅恢复与 sid 匹配的本地缓存；最终以服务端拉取为准（见 auth + currentSessionId effect）
            try {
              const scopedMessages = readSessionScopedItem(STORAGE_KEY_MESSAGES, sid);
              if (scopedMessages) {
                const parsed = JSON.parse(scopedMessages);
                if (Array.isArray(parsed) && parsed.length > 0) {
                  setMessages(stripNonChatMessages(sortSessionMessagesByTime(parsed)));
                  messagesBoundSessionIdRef.current = sid;
                }
              }
              const scopedContext = readSessionScopedItem(STORAGE_KEY_CONTEXT, sid);
              if (scopedContext) {
                const parsedCtx = JSON.parse(scopedContext);
                if (parsedCtx && typeof parsedCtx === "object") {
                  if (!parsedCtx.workflowState) parsedCtx.workflowState = "idle";
                  setContext(parsedCtx);
                }
              }
            } catch (e) {
              console.warn("[HomePage] 恢复分桶缓存失败，将使用服务端消息:", e);
            }
          }
        }
      } catch (e) {
        console.error("[HomePage] 恢复当前会话 ID 失败:", e);
      }
    }
  }, []);

  // 将当前会话 ID 写入 sessionStorage（标签页级，避免多标签互相覆盖）
  useEffect(() => {
    if (typeof window === "undefined" || !mounted) return;
    try {
      if (currentSessionId) {
        writeTabItem(STORAGE_KEY_CURRENT_SESSION_ID, String(currentSessionId));
      } else {
        removeTabItem(STORAGE_KEY_CURRENT_SESSION_ID);
      }
    } catch (e) {
      console.warn("[HomePage] 同步当前会话 ID 到 sessionStorage 失败:", e);
    }
  }, [currentSessionId, mounted]);

  // 保存当前会话到后端（如果存在 currentSessionId）
  // options.reloadSessions: 是否在保存成功后刷新左侧会话列表（默认 false，避免每次回复造成左侧闪烁）
  // 不传 title：标题仅由创建会话、侧栏重命名等显式写入；避免保存消息/切换会话时按首条用户消息覆盖改名
  const saveCurrentSession = React.useCallback(async (options = { reloadSessions: false }) => {
    const targetSessionId = options.sessionId ?? currentSessionId;
    const targetMessages = options.messages ?? messages;
    const targetContext = options.context ?? context;
    if (!targetSessionId) return;

    if (
      !options.force &&
      !isSessionPersistDirty(
        sessionPersistSnapshotRef,
        targetSessionId,
        targetMessages,
        targetContext
      )
    ) {
      return;
    }

    try {
      let messagesForSave = targetMessages;
      const explicitSessionPayload =
        options.sessionId != null && options.messages != null;
      if (
        !explicitSessionPayload &&
        messagesBoundSessionIdRef.current !== targetSessionId
      ) {
        console.warn(
          "[HomePage] 保存时 messages 与 session 未绑定，改从服务端读取后再保存"
        );
        try {
          const bundle = await fetchSessionBundleFromServer(targetSessionId);
          messagesForSave = bundle.messages;
        } catch (fetchErr) {
          console.warn("[HomePage] 无法拉取服务端消息，跳过保存:", fetchErr);
          return;
        }
      }

      let messagesToPersist = normalizeSessionMessagesForStorage(messagesForSave);
      if (!options.skipMergeFetch) {
        try {
          const latestRes = await fetch(`/api/sessions/${targetSessionId}`, {
            credentials: 'include',
          });
          const latestData = await latestRes.json().catch(() => ({}));
          if (latestRes.ok && latestData.success && Array.isArray(latestData.session?.messages)) {
            messagesToPersist = normalizeSessionMessagesForStorage(
              mergeSessionMessages(messagesForSave, latestData.session.messages, {
                sessionCreatedAt: latestData.session.createdAt || undefined,
              })
            );
          }
        } catch (mergeErr) {
          console.warn('[HomePage] 保存前合并服务端消息失败，使用本地排序结果:', mergeErr);
        }
      }

      const response = await fetch(`/api/sessions/${targetSessionId}`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: messagesToPersist,
          context: targetContext,
        }),
      });
      
      const data = await response.json();
      if (data.success) {
        rememberSessionPersistBaseline(
          sessionPersistSnapshotRef,
          targetSessionId,
          messagesToPersist,
          targetContext
        );
        if (options.reloadSessions !== false) {
          await loadCampaignSessions();
        }
      }
    } catch (error) {
      console.error('[HomePage] 保存会话失败:', error);
    }
  }, [currentSessionId, messages, context, loadCampaignSessions, loading]);

  // 保存消息到 sessionStorage（标签页级，带错误处理和存储限制）
  useEffect(() => {
    if (typeof window === "undefined" || !mounted) return;

    if (localStorageSaveTimerRef.current) {
      clearTimeout(localStorageSaveTimerRef.current);
      localStorageSaveTimerRef.current = null;
    }

    if (loading) return;
    if (!currentSessionId) return;
    if (messagesBoundSessionIdRef.current !== currentSessionId) return;

    localStorageSaveTimerRef.current = setTimeout(() => {
      try {
        const messagesToSave = stripNonChatMessages(sortSessionMessagesByTime(messages)).slice(-50);
        
        const cleanedMessages = messagesToSave.map(msg => {
          const cleaned = { ...msg };
          if (cleaned.thinking?.screenshots) {
            cleaned.thinking = {
              ...cleaned.thinking,
              screenshots: []
            };
          }
          if (cleaned.thinking?.browserSteps) {
            cleaned.thinking = {
              ...cleaned.thinking,
              browserSteps: []
            };
          }
          if (cleaned.thinking?.influencerAnalyses) {
            cleaned.thinking = {
              ...cleaned.thinking,
              influencerAnalyses: []
            };
          }
          return cleaned;
        });
        
        const messagesJson = JSON.stringify(cleanedMessages);
        
        if (messagesJson.length > 4 * 1024 * 1024) {
          console.warn('[HomePage] 消息数据过大，只保存最近的 30 条消息');
          const limitedMessages = cleanedMessages.slice(-30);
          writeSessionScopedItem(
            STORAGE_KEY_MESSAGES,
            currentSessionId,
            JSON.stringify(limitedMessages)
          );
        } else {
          writeSessionScopedItem(
            STORAGE_KEY_MESSAGES,
            currentSessionId,
            messagesJson
          );
        }
      } catch (error) {
        if (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
          console.warn('[HomePage] sessionStorage 配额已满，尝试清理并只保存最近的 20 条消息');
          try {
            const limitedMessages = messages.slice(-20).map(msg => {
              const cleaned = { ...msg };
              if (cleaned.thinking?.screenshots) {
                cleaned.thinking = { ...cleaned.thinking, screenshots: [] };
              }
              if (cleaned.thinking?.influencerAnalyses) {
                cleaned.thinking = { ...cleaned.thinking, influencerAnalyses: [] };
              }
              return cleaned;
            });
            writeSessionScopedItem(
              STORAGE_KEY_MESSAGES,
              currentSessionId,
              JSON.stringify(limitedMessages)
            );
          } catch (retryError) {
            console.error('[HomePage] 无法保存消息到 sessionStorage:', retryError);
            clearChatPersistenceKeys();
          }
        } else {
          console.error('[HomePage] 保存消息到 sessionStorage 失败:', error);
        }
      }
    }, 400);

    return () => {
      if (localStorageSaveTimerRef.current) {
        clearTimeout(localStorageSaveTimerRef.current);
        localStorageSaveTimerRef.current = null;
      }
    };
  }, [messages, mounted, loading, currentSessionId]);

  // 保存上下文到 sessionStorage（按 sessionId 分桶）
  useEffect(() => {
    if (typeof window !== "undefined" && mounted && currentSessionId) {
      if (messagesBoundSessionIdRef.current !== currentSessionId) return;
      try {
        const contextJson = JSON.stringify(context);
        writeSessionScopedItem(STORAGE_KEY_CONTEXT, currentSessionId, contextJson);
      } catch (error) {
        if (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
          console.warn('[HomePage] sessionStorage 配额已满，无法保存上下文');
          try {
            removeTabItem(STORAGE_KEY_CONTEXT);
          } catch (clearError) {
            console.error('[HomePage] 无法清除上下文数据:', clearError);
          }
        } else {
          console.error('[HomePage] 保存上下文到 sessionStorage 失败:', error);
        }
      }
    }
  }, [context, mounted, currentSessionId]);

  // 在「执行阶段」（已发布）加载执行进度数据（campaignId 来自 session 解析，非 context）
  useEffect(() => {
    const campaignId = resolvedCampaignId;

    if (!campaignId || !isExecutionPhaseGlobal) {
      setExecutionStatus(null);
      setExecutionError(null);
      setExecutionLoading(false);
      return;
    }

    const rememberedStage = executionStageByCampaignRef.current.get(campaignId) || "contacted";
    const nextStage = EXECUTION_EXPORTABLE_STAGES.has(rememberedStage) || rememberedStage === "analyzed"
      ? rememberedStage
      : "contacted";
    setActiveExecutionStage(nextStage);

    const cached = executionCacheRef.current.get(campaignId);
    setExecutionStatus(cached?.data || null);
    setExecutionError(null);
    setExecutionLoading(!cached?.data);

    if (nextStage === "analyzed") {
      const analyzedCached = analyzedCacheRef.current.get(campaignId);
      if (analyzedCached) {
        setAnalyzedCandidatesItems(analyzedCached.items || []);
        setAnalyzedCandidatesNextBeforeId(analyzedCached.nextBeforeId || null);
        setAnalyzedCandidatesTotal(analyzedCached.total ?? null);
        setAnalyzedDbRecommendedCount(analyzedCached.recommendedCount ?? null);
        setAnalyzedDbNotRecommendedCount(analyzedCached.notRecommendedCount ?? null);
        setAnalyzedCandidatesReadyCampaignId(
          Date.now() - analyzedCached.fetchedAt <= EXECUTION_CACHE_TTL_MS ? campaignId : null
        );
      }
    }

    void loadExecutionStatusPage(nextStage === "analyzed" ? "contacted" : nextStage, {
      campaignId,
      quiet: Boolean(cached?.data),
    });
  }, [resolvedCampaignId, isExecutionPhaseGlobal]);

  // 在「执行阶段」加载执行节奏 & 汇报配置（用于工作笔记）
  useEffect(() => {
    const campaignId = resolvedCampaignId;

    if (!campaignId || !isExecutionPhaseGlobal) {
      setExecutionConfig(null);
      setExecutionConfigError(null);
      return;
    }

    let cancelled = false;

    const loadReportConfig = async () => {
      try {
        setExecutionConfigError(null);
        const res = await fetch(`/api/campaigns/${campaignId}/report-config`);
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        const data = await res.json();
        if (!cancelled) {
          if (data.success) {
            setExecutionConfig(data);
          } else {
            setExecutionConfigError(data.error || "获取执行配置失败");
          }
        }
      } catch (e) {
        if (!cancelled) {
          console.error("[HomePage] 获取执行配置失败:", e);
          setExecutionConfigError(e.message || "获取执行配置失败");
        }
      }
    };

    loadReportConfig();

    return () => {
      cancelled = true;
    };
  }, [resolvedCampaignId, isExecutionPhaseGlobal]);

  // 在「执行阶段」预加载工作笔记历史（先历史后实时）
  useEffect(() => {
    const campaignId = resolvedCampaignId;
    const boundSessionId = currentSessionId;

    if (!showKeywordWorkNotes || !campaignId || !boundSessionId || !isExecutionPhaseGlobal) {
      keywordWorkNotesCampaignRef.current = null;
      setKeywordWorkNotes([]);
      return;
    }

    keywordWorkNotesCampaignRef.current = campaignId;
    keywordWorkNotesSessionRef.current = boundSessionId;
    setKeywordWorkNotes([]);

    let cancelled = false;

    const loadWorkNotes = async () => {
      try {
        const res = await fetch(`/api/campaigns/${campaignId}/work-notes?limit=200`);
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        const data = await res.json();
        if (
          cancelled ||
          !data?.success ||
          keywordWorkNotesCampaignRef.current !== campaignId ||
          keywordWorkNotesSessionRef.current !== boundSessionId
        ) {
          return;
        }
        const incoming = Array.isArray(data.notes) ? data.notes : [];
        setKeywordWorkNotes(sortKeywordWorkNotesChronological(incoming));
      } catch (e) {
        if (!cancelled) {
          console.error("[HomePage] 获取工作笔记历史失败:", e);
        }
      }
    };

    loadWorkNotes();
    const pollTimer = setInterval(loadWorkNotes, 12000);

    return () => {
      cancelled = true;
      clearInterval(pollTimer);
    };
  }, [resolvedCampaignId, currentSessionId, isExecutionPhaseGlobal, showKeywordWorkNotes]);

  /** 拉取侧栏未读汇总（每个 session 的聊天未读 + 红人未读红人数） */
  const refreshUnreadSummary = useCallback(async () => {
    if (!authUser) return;
    try {
      const res = await fetch("/api/notifications/unread-summary", {
        credentials: "include",
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) return;
      setUnreadSummary(data.sessions || {});
    } catch (e) {
      console.warn("[HomePage] 未读汇总拉取失败:", e?.message || e);
    }
  }, [authUser]);

  /** 拉取当前 campaign 的未读明细（各 tab 红人数 + 每个红人未读数） */
  const refreshUnreadDetail = useCallback(async (campaignId) => {
    const cid = campaignId || resolvedCampaignId;
    if (!cid) {
      setUnreadDetail(null);
      return;
    }
    const reqSeq = ++unreadDetailReqSeqRef.current;
    try {
      const res = await fetch(
        `/api/notifications/unread-detail?campaignId=${encodeURIComponent(cid)}`,
        { credentials: "include", cache: "no-store" }
      );
      const data = await res.json().catch(() => ({}));
      if (reqSeq !== unreadDetailReqSeqRef.current) return;
      if (!res.ok || !data?.success) return;
      setUnreadDetail({
        campaignId: cid,
        byStage: data.byStage || {},
        byInfluencer: data.byInfluencer || {},
        total: Number(data.total || 0),
      });
    } catch (e) {
      console.warn("[HomePage] 未读明细拉取失败:", e?.message || e);
    }
  }, [resolvedCampaignId]);

  /** 标记会话聊天框已读（水位按真实登录用户记） */
  const markSessionRead = useCallback(async (sessionId, token = "") => {
    const sid = String(sessionId || "").trim();
    if (!sid) return;
    const key = `session:${sid}:${token}`;
    if (lastMarkedSessionRef.current === key) return;
    lastMarkedSessionRef.current = key;
    try {
      await fetch("/api/notifications/mark-read", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "session", sessionId: sid }),
      });
      setUnreadSummary((prev) => {
        const cur = prev[sid];
        if (!cur) return prev;
        const red = Number(cur.red || 0);
        const next = { ...prev };
        if (red > 0) next[sid] = { chat: 0, red, total: red };
        else delete next[sid];
        return next;
      });
    } catch (e) {
      lastMarkedSessionRef.current = null;
      console.warn("[HomePage] 标记会话已读失败:", e?.message || e);
    }
  }, []);

  // 切会话 / 切 campaign：清掉上一份未读明细，并允许重新标记已读
  useEffect(() => {
    unreadDetailReqSeqRef.current += 1;
    setUnreadDetail(null);
    lastMarkedSessionRef.current = null;
  }, [resolvedCampaignId, currentSessionId]);

  // 未读提示：60s 轮询（页面隐藏时暂停），进入即先拉一次
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!mounted || !authUser) return;
    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      if (document.visibilityState !== "visible") return;
      await refreshUnreadSummary();
      if (resolvedCampaignId) await refreshUnreadDetail(resolvedCampaignId);
    };

    void tick();
    const intervalId = setInterval(tick, UNREAD_POLL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void tick();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [mounted, authUser, resolvedCampaignId, refreshUnreadSummary, refreshUnreadDetail]);

  // 红人卡片展开沟通记录后：立即刷新未读明细与侧栏汇总
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onInfluencerRead = () => {
      void refreshUnreadDetail();
      void refreshUnreadSummary();
    };
    window.addEventListener("maxin:influencer-read", onInfluencerRead);
    return () => window.removeEventListener("maxin:influencer-read", onInfluencerRead);
  }, [refreshUnreadDetail, refreshUnreadSummary]);

  // 未读提示：聊天滚到底部即标记该会话已读（方案约定「打开且滚到底部即已读」）
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!isExecutionPhaseGlobal || !currentSessionId) return;
    if (document.visibilityState !== "visible") return;
    if (!shouldAutoScrollRef.current) return;
    const assistantCount = Array.isArray(messages)
      ? messages.filter((m) => m?.role === "assistant").length
      : 0;
    void markSessionRead(currentSessionId, `a${assistantCount}`);
  }, [isExecutionPhaseGlobal, currentSessionId, messages, markSessionRead]);

  /** 当前 campaign 的未读明细（防止切换瞬间拿到上一份） */
  const activeUnreadDetail = useMemo(
    () =>
      unreadDetail && unreadDetail.campaignId === resolvedCampaignId
        ? unreadDetail
        : null,
    [unreadDetail, resolvedCampaignId]
  );

  /** 红人卡片红色数字：新增未读沟通记录数（不含寄样条目） */
  const unreadCardCount = useCallback(
    (item) => {
      const handle = String(item?.id || "").trim();
      if (!handle || !activeUnreadDetail?.byInfluencer) return 0;
      return Number(activeUnreadDetail.byInfluencer[handle]?.cardUnread || 0);
    },
    [activeUnreadDetail]
  );

  /** tab / 子 tab 徽标数字（有未读的红人数） */
  const unreadStageBadge = useCallback(
    (key) => {
      if (!key || !activeUnreadDetail?.byStage) return 0;
      return Number(activeUnreadDetail.byStage[key] || 0);
    },
    [activeUnreadDetail]
  );

  /** 侧栏徽标数字：聊天未读 + 红人未读红人数 */
  const sessionUnreadTotal = useCallback(
    (sessionId) => Number(unreadSummary?.[String(sessionId)]?.total || 0),
    [unreadSummary]
  );

  const refreshAuthUser = useCallback(async () => {
    try {
      const r = await fetch("/api/auth/me", { credentials: "include" });
      const d = await r.json().catch(() => ({}));
      if (d.success && d.user) setAuthUser(d.user);
    } catch {
      /* ignore */
    }
  }, []);

  const precheckApproveQuote = useCallback(async (influencerId, quoteOptionId = null) => {
    const cid = resolvedCampaignId;
    if (!cid) return { ok: false, error: "缺少 Campaign" };
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(`/api/campaigns/${cid}/execution`, {
        method: "PATCH",
        credentials: "include",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          influencerId,
          action: "precheckApproveQuote",
          payload: { quoteOptionId },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return {
          ok: false,
          error: data.error || "余额预检失败",
          code: data.code || null,
        };
      }
      return {
        ok: true,
        budgetConfirmation: data.budgetConfirmation,
        chargeAmount: data.chargeAmount,
        currentBalance: data.currentBalance,
        balanceAfter: data.balanceAfter,
      };
    } catch (err) {
      if (err?.name === "AbortError") {
        return { ok: false, error: "余额预检超时，请稍后重试" };
      }
      return { ok: false, error: err?.message || "余额预检失败" };
    } finally {
      window.clearTimeout(timeoutId);
    }
  }, [resolvedCampaignId]);

  const patchExecution = useCallback(
    async (action, influencerId, payload = {}) => {
      const cid = resolvedCampaignId;
      if (!cid) return;
      const pending = executionRequests.current;
      if (pending.has(influencerId)) return { ok: false };
      pending.add(influencerId);
      setPatchingIds(new Set(pending));
      try {
        const submit = async (body) => {
          const res = await fetch(`/api/campaigns/${cid}/execution`, {
            method: "PATCH", credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ influencerId, action, payload: body }),
          });
          return res.json().catch(() => ({}));
        };
        let data = await submit(payload);
        if (action === "submitQuote" && data.code === "confirm_counter_budget" && data.budgetConfirmation) {
          if (resolvedCampaignIdRef.current !== cid || !confirmBudgetOverride(data.budgetConfirmation, "还价")) return { ok: false };
          data = await submit({ ...payload, budgetConfirmation: data.budgetConfirmation });
        }
        if (!data.success) throw new Error(data.error || "更新失败");
        if (resolvedCampaignIdRef.current !== cid) return { ok: true };
        const selecting = action === "selectQuoteOption";
        const moved = selecting && !!data.budgetReview?.overBudget !== (activePendingPriceSubTab === "overBudget");
        rememberExecutionListScroll(influencerId, (selecting && !moved) || action === "submitQuote");
        setExecutionStatus((prev) => {
          if (!prev?.columns) return prev;
          // 操作期间用户切了 campaign：丢弃过期结果，避免把这张卡写进另一个 campaign
          if (prev.campaignId != null && String(prev.campaignId) !== String(cid)) {
            return prev;
          }
          const columns = Object.fromEntries(
            Object.entries(prev.columns).map(([key, rows]) => [
              key,
              Array.isArray(rows) ? [...rows] : rows,
            ])
          );
          let currentColumn = null;
          let currentRow = null;
          for (const [key, rows] of Object.entries(columns)) {
            if (!Array.isArray(rows)) continue;
            const index = rows.findIndex((row) => row?.id === influencerId);
            if (index < 0) continue;
            currentColumn = key;
            currentRow = rows[index];
            if (action === "selectQuoteOption" || action === "submitQuote") {
              rows[index] = {
                ...currentRow,
                ...(data.budgetReview !== undefined ? { budgetReview: data.budgetReview } : {}),
                ...(data.quoteEntry ? { quoteNegotiation: [...(currentRow.quoteNegotiation || []), data.quoteEntry] } : {}),
                ...(data.selectedQuoteOption ? {
                  flatFeeUsd: data.selectedQuoteOption.amountUsd,
                  latestDeliverables: data.selectedQuoteOption.deliverables,
                } : {}),
                selectedQuoteOptionId:
                  data.selectedQuoteOptionId || currentRow.selectedQuoteOptionId,
                selectedQuoteOption:
                  data.selectedQuoteOption || currentRow.selectedQuoteOption,
                selectedQuoteOptionAt:
                  data.selectedQuoteOptionAt || currentRow.selectedQuoteOptionAt,
              };
              const next = { ...prev, columns, totalByStage: data.totalByStage || prev.totalByStage };
              const cached = executionCacheRef.current.get(cid);
              executionCacheRef.current.set(cid, { ...cached, data: next });
              return next;
            }
            rows.splice(index, 1);
            break;
          }
          if (!currentRow) return prev;

          const nextStage = data.stage || currentRow.stage;
          const nextRow = {
            ...currentRow,
            stage: nextStage,
            ...(action === "rejectQuote"
              ? {
                  quoteRejectedAt: new Date().toISOString(),
                  rejectReason: null,
                }
              : {}),
            ...(data.flatFeeUsd != null ? { flatFeeUsd: data.flatFeeUsd } : {}),
            ...(data.currency ? { currency: data.currency } : {}),
          };
          if (data.quoteEntry) {
            const history = Array.isArray(currentRow.quoteNegotiation)
              ? currentRow.quoteNegotiation
              : [];
            nextRow.quoteNegotiation = [...history, data.quoteEntry];
          }

          const targetColumn =
            nextStage === "pending_sample"
              ? "pendingSample"
              : nextStage === "pending_shipping_address"
              ? "pendingShippingAddress"
              : nextStage === "pending_script" ||
                nextStage === "script_review" ||
                nextStage === "video_review" ||
                nextStage === "pending_video"
                ? "pendingDraft"
                : nextStage === "published"
                  ? "published"
                  : nextStage === "pending_quote"
                    ? "contacted"
                    : "pendingPrice";
          if (!Array.isArray(columns[targetColumn])) columns[targetColumn] = [];
          columns[targetColumn] = [nextRow, ...columns[targetColumn]];

          const totalByStage = { ...(prev.totalByStage || {}) };
          if (currentColumn !== targetColumn) {
            const mainColumn = (key) =>
              key === "pendingShippingAddress" || key === "pendingSample"
                ? "pendingSample"
                : key;
            const currentMain = mainColumn(currentColumn);
            const targetMain = mainColumn(targetColumn);
            if (currentMain !== targetMain) {
              totalByStage[currentMain] = Math.max(
                0,
                Number(totalByStage[currentMain] || 0) - 1
              );
              totalByStage[targetMain] = Number(totalByStage[targetMain] || 0) + 1;
            }
            if (currentColumn === "pendingShippingAddress") {
              totalByStage.pendingShippingAddress = Math.max(
                0,
                Number(totalByStage.pendingShippingAddress || 0) - 1
              );
            }
            if (targetColumn === "pendingShippingAddress") {
              totalByStage.pendingShippingAddress =
                Number(totalByStage.pendingShippingAddress || 0) + 1;
            }
            if (currentColumn === "pendingSample") {
              totalByStage.pendingSampleReady = Math.max(
                0,
                Number(totalByStage.pendingSampleReady || 0) - 1
              );
            }
            if (targetColumn === "pendingSample") {
              totalByStage.pendingSampleReady =
                Number(totalByStage.pendingSampleReady || 0) + 1;
            }
          }
          const reviewCountKey = currentRow.budgetReview?.overBudget
            ? "pendingPriceOverBudget"
            : "pendingPricePending";
          if (action === "rejectQuote" || action === "approveQuote") {
            totalByStage[reviewCountKey] = Math.max(
              0,
              Number(totalByStage[reviewCountKey] || 0) - 1
            );
            if (action === "rejectQuote") {
              totalByStage.pendingPriceRejected =
                Number(totalByStage.pendingPriceRejected || 0) + 1;
            }
          } else if (action === "reopenQuote") {
            totalByStage.pendingPriceRejected = Math.max(
              0,
              Number(totalByStage.pendingPriceRejected || 0) - 1
            );
            totalByStage[reviewCountKey] = Number(totalByStage[reviewCountKey] || 0) + 1;
          }
          // 卡片操作后不再整列重取：优先用 PATCH 一并返回的权威计数，缺失时退回本地乐观计数
          const authoritativeTotalByStage =
            data.totalByStage && typeof data.totalByStage === "object"
              ? data.totalByStage
              : null;
          const nextStatus = {
            ...prev,
            columns,
            totalByStage: authoritativeTotalByStage || totalByStage,
          };
          // 本地已就地更新，缓存同步更新，避免切 campaign 再回来时先闪一下旧状态
          const previousCache = executionCacheRef.current.get(cid);
          executionCacheRef.current.set(cid, {
            data: nextStatus,
            fetchedAtByStage: { ...(previousCache?.fetchedAtByStage || {}) },
          });
          return nextStatus;
        });

        // 不再整列重取：该行由上面的本地更新 + PATCH 返回结果就地更新，列表不动、位置不跳。
        // 其余汇总信息依赖自然刷新点（切 campaign / 重新进入页面 / 加载更多）。
        if (action === "approveQuote") {
          void refreshAuthUser();
        }
        return { ok: true, ...data };
      } catch (err) {
        console.error(err);
        alert(err.message || "更新失败");
        return { ok: false, error: err.message || "更新失败" };
      } finally {
        pending.delete(influencerId);
        setPatchingIds(new Set(pending));
      }
    },
    [
      resolvedCampaignId,
      refreshAuthUser,
      rememberExecutionListScroll,
      activePendingPriceSubTab,
    ]
  );

  const exportExecutionStage = useCallback(
    async (stageKey) => {
      const cid = resolvedCampaignId;
      if (!cid || !EXECUTION_EXPORTABLE_STAGES.has(stageKey)) return;
      setExecutionExportingStage(stageKey);
      try {
        const res = await fetch(
          `/api/campaigns/${encodeURIComponent(cid)}/execution-export?stage=${encodeURIComponent(stageKey)}`
        );
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `导出失败 (HTTP ${res.status})`);
        }
        const blob = await res.blob();
        const cd = res.headers.get("Content-Disposition") || "";
        let filename = "execution-export.xlsx";
        const utf8Match = cd.match(/filename\*=UTF-8''([^;\s]+)/i);
        if (utf8Match) {
          try {
            filename = decodeURIComponent(utf8Match[1]);
          } catch {
            filename = utf8Match[1];
          }
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.rel = "noopener";
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        console.error("[HomePage] 导出执行进度失败:", err);
        alert(err.message || "导出失败");
      } finally {
        setExecutionExportingStage(null);
      }
    },
    [resolvedCampaignId]
  );

  // 智能自动滚动：只在用户发送消息或AI开始新回复时滚动，不在步骤更新时滚动
  useEffect(() => {
    const shouldForce = forceScrollToBottomRef.current;
    if (!shouldAutoScrollRef.current && !shouldForce) return;
    if (!messagesEndRef.current) return;

    // 非强制滚动时：用户手动上滑查看历史则不自动滚到底
    if (!shouldForce && chatContainerRef.current) {
      const container = chatContainerRef.current;
      const isNearBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight < 200;
      if (!isNearBottom) return;
    }

    const scrollBehavior = shouldForce ? "auto" : "smooth";
    setTimeout(() => {
      if (!messagesEndRef.current) return;
      if (!shouldAutoScrollRef.current && !forceScrollToBottomRef.current) return;
      messagesEndRef.current.scrollIntoView({ behavior: scrollBehavior });
      forceScrollToBottomRef.current = false;
    }, 50);
  }, [messages]);

  async function handleSend(e) {
    e.preventDefault();
    const hasAttachments = pendingChatAttachments.length > 0;
    const activeSessionId =
      messagesBoundSessionIdRef.current ||
      currentSessionIdRef.current ||
      currentSessionId;
    if (
      (!input.trim() && !hasAttachments) ||
      (activeSessionId && activeChatSessionIdsRef.current.has(activeSessionId))
    ) return;
    if (sessionSwitchingRef.current) return;
    if (!authChecked) return;
    const trimmed = input.trim();
    if (!authUser) {
      pendingSendRef.current = trimmed || (hasAttachments ? "[attachments]" : "");
      setLoginOpen(true);
      return;
    }
    await runChatSend(trimmed, hasAttachments ? [...pendingChatAttachments] : undefined);
  }

  async function refreshCurrentSessionMessages() {
    if (!currentSessionId) return;
    if (
      loadingRef.current ||
      activeChatSessionIdsRef.current.has(currentSessionId)
    ) return;
    try {
      const bundle = await fetchSessionBundleFromServer(currentSessionId);
      setMessages(bundle.messages);
      messagesBoundSessionIdRef.current = currentSessionId;
      currentSessionCreatedAtRef.current = bundle.createdAt || null;
      forceScrollToBottomRef.current = true;
      shouldAutoScrollRef.current = true;
      rememberSessionPersistBaseline(
        sessionPersistSnapshotRef,
        currentSessionId,
        bundle.messages,
        bundle.context
      );
    } catch (e) {
      console.warn("[HomePage] 刷新会话消息失败:", e);
    }
  }

  /** 批量上传聊天附件：单封最多 MAX_ATTACHMENTS_PER_MESSAGE 个，部分失败不影响已成功的。 */
  async function uploadChatAttachmentFiles(rawFiles) {
    // 必须先快照成普通数组：input.files / dataTransfer.files 是实时列表，
    // 调用方一旦清空 input.value 就会把它一起清空（历史 bug：选完文件没反应）。
    const files = snapshotPickedFiles(rawFiles);
    if (!files.length) return;
    if (!authUser) {
      setLoginOpen(true);
      return;
    }
    if (!isExecutionPhaseGlobal || !currentSessionId) {
      window.alert("请在 Campaign 执行阶段上传附件。");
      return;
    }

    const { accepted, rejected } = pickAcceptableAttachments(
      files,
      pendingChatAttachments,
      MAX_ATTACHMENTS_PER_MESSAGE
    );
    if (rejected.length) window.alert(rejected.join("\n"));
    if (!accepted.length) return;

    setImportListUploading(true);
    const uploaded = [];
    try {
      for (const file of accepted) {
        uploaded.push(await uploadChatAttachmentFile(currentSessionId, file));
      }
    } catch (err) {
      window.alert(err?.message || String(err));
    } finally {
      if (uploaded.length) {
        setPendingChatAttachments((prev) =>
          [...prev, ...uploaded].slice(0, MAX_ATTACHMENTS_PER_MESSAGE)
        );
      }
      setImportListUploading(false);
    }
  }

  async function handleInfluencerListFileChange(e) {
    // 先取数组再清空 input，否则清空会同时清掉这份实时 FileList
    const files = snapshotPickedFiles(e.target.files);
    e.target.value = "";
    await uploadChatAttachmentFiles(files);
  }

  function handleChatComposerDragOver(e) {
    e.preventDefault();
    e.stopPropagation();
  }

  async function handleChatComposerDrop(e) {
    e.preventDefault();
    e.stopPropagation();
    const files = snapshotPickedFiles(e.dataTransfer?.files);
    await uploadChatAttachmentFiles(files);
  }

  async function runChatSend(trimmedContent, attachments) {
    // 用户发送消息时，启用自动滚动
    shouldAutoScrollRef.current = true;

    const attachmentList = Array.isArray(attachments) ? attachments : undefined;
    const displayContent =
      String(trimmedContent || "").trim() ||
      (attachmentList?.length
        ? `上传附件：${attachmentList.map((a) => a?.name || "文件").join("、")}`
        : "");

    let sessionIdForChat =
      messagesBoundSessionIdRef.current ||
      currentSessionIdRef.current ||
      currentSessionId;
    let chatContext = context;
    let baseMessages = messages;

    if (sessionIdForChat) {
      try {
        const bundle = await fetchSessionBundleFromServer(sessionIdForChat);
        if (chatContext.previewToken && bundle.context.previewToken !== chatContext.previewToken) {
          setMessages(bundle.messages);
          setContext(bundle.context);
          window.alert("投放信息已更新，请核对最新内容后再操作。");
          return;
        }
        baseMessages = bundle.messages;
        chatContext = bundle.context;
        currentSessionCreatedAtRef.current = bundle.createdAt || null;
        if (messagesBoundSessionIdRef.current !== sessionIdForChat) {
          setMessages(baseMessages);
          setContext(chatContext);
        }
        messagesBoundSessionIdRef.current = sessionIdForChat;
        rememberSessionPersistBaseline(
          sessionPersistSnapshotRef,
          sessionIdForChat,
          baseMessages,
          chatContext
        );
      } catch (err) {
        window.alert(
          `无法加载当前 Campaign 的对话记录：${err?.message || String(err)}。请刷新或重新切换 Campaign 后再试。`
        );
        return;
      }
    }

    const userMessage = {
      role: "user",
      content: displayContent,
      createdAt: chatMessageCompletedAt(),
      ...(attachmentList?.length ? { attachments: attachmentList } : {}),
    };

    const nextMessages = [...baseMessages, userMessage];
    setInput("");
    setPendingChatAttachments([]);
    loadingRef.current = true;
    setLoading(true);
    // 执行总览保持挂载，只更新工作实况未读数。
    workLiveAutoSwitchedRef.current = false;
    workLiveUserPinnedNonLiveRef.current = false;

    // 创建助手消息占位符，用于实时更新
    const assistantMessageIndex = nextMessages.length;
    const initialAssistantMessage = {
      role: "assistant",
      name: "Bin",
      content: "",
      thinking: {
        steps: [],
        currentState: chatContext.workflowState || "idle",
        nextState: null,
        toolCall: null,
        subAgentResult: null,
        browserSteps: [], // 初始化浏览器步骤
        screenshots: [], // 初始化截图
      },
      isThinkingExpanded: true // 默认展开思考过程（Cursor 风格）
    };
    setMessages([...nextMessages, initialAssistantMessage]);
    messagesBoundSessionIdRef.current = sessionIdForChat;

    // 与本轮请求绑定的会话 ID（新建会话时 setState 尚未生效，不能依赖闭包里的 currentSessionId）
    activeChatSessionRef.current = sessionIdForChat;

    try {
      // 如果还没有会话 ID，创建新会话
      if (!sessionIdForChat) {
        try {
          const title = trimmedContent.slice(0, 50) || '新 Campaign';
          const createRes = await fetch('/api/sessions', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title,
              messages: nextMessages,
              context: chatContext,
              status: 'draft',
            }),
          });
          let createData = {};
          try {
            createData = await createRes.json();
          } catch {
            createData = {};
          }
          if (createData.success && createData.session?.id) {
            sessionIdForChat = createData.session.id;
            activeChatSessionRef.current = sessionIdForChat;
            currentSessionIdRef.current = sessionIdForChat;
            messagesBoundSessionIdRef.current = sessionIdForChat;
            setCurrentSessionId(createData.session.id);
            await loadCampaignSessions();
          } else {
            const errMsg =
              createData.error ||
              createData.message ||
              (!createRes.ok ? `HTTP ${createRes.status}` : "创建会话未返回成功");
            console.error("[HomePage] 创建会话失败:", errMsg, createRes.status, createData);
            window.alert(
              `无法创建会话，不能发起对话。\n\n原因：${errMsg}\n\n若刚换账号登录，请关闭本提示后重试；仍失败请联系管理员查看服务日志。`
            );
          }
        } catch (error) {
          console.error('[HomePage] 创建会话失败:', error);
          window.alert(
            `无法创建会话（网络或服务器异常）：${error?.message || String(error)}\n\n请稍后重试。`
          );
        }
      }

      if (!sessionIdForChat) {
        setMessages((prev) => {
          const updated = [...prev];
          if (updated[assistantMessageIndex]) {
            updated[assistantMessageIndex] = {
              ...updated[assistantMessageIndex],
              content: '无法发起对话：缺少会话 ID。请刷新后重试。',
              createdAt: chatMessageCompletedAt(),
            };
          }
          return updated;
        });
        return;
      }

      chatDraftRef.current = {
        sessionId: sessionIdForChat,
        messages: [...nextMessages, initialAssistantMessage],
      };
      chatDraftsBySessionRef.current.set(sessionIdForChat, [
        ...nextMessages,
        initialAssistantMessage,
      ]);
      activeChatSessionRef.current = sessionIdForChat;
      activeChatSessionIdsRef.current.add(sessionIdForChat);

      const shouldApplyChatToUi = () =>
        currentSessionIdRef.current === sessionIdForChat &&
        messagesBoundSessionIdRef.current === sessionIdForChat;

      const applyChatDraft = (updater) => {
        const draftMessages = chatDraftsBySessionRef.current.get(sessionIdForChat);
        if (!draftMessages) return null;
        const updated =
          typeof updater === "function" ? updater(draftMessages) : updater;
        chatDraftsBySessionRef.current.set(sessionIdForChat, updated);
        if (chatDraftRef.current?.sessionId === sessionIdForChat) {
          chatDraftRef.current = { sessionId: sessionIdForChat, messages: updated };
        }
        if (shouldApplyChatToUi()) {
          setMessages(updated);
        }
        return updated;
      };

      const scheduleChatRoundPersist = (messagesSnapshot, contextSnapshot) => {
        setTimeout(async () => {
          await saveCurrentSession({
            sessionId: sessionIdForChat,
            messages: messagesSnapshot,
            context: contextSnapshot,
            reloadSessions: false,
            force: true,
          });
          if (
            !activeChatSessionIdsRef.current.has(sessionIdForChat) &&
            chatDraftsBySessionRef.current.get(sessionIdForChat) === messagesSnapshot
          ) {
            chatDraftsBySessionRef.current.delete(sessionIdForChat);
          }
        }, 1000);
      };

      const res = await fetch("/api/chat", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messages: nextMessages,
          context: chatContext,
          sessionId: sessionIdForChat,
          turnId: globalThis.crypto?.randomUUID?.(),
          stream: true // 启用流式传输
        })
      });

      if (res && !res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || "请求失败");
      }

      // 检查是否是流式响应
      const contentType = res?.headers.get("content-type");
      if (contentType && contentType.includes("text/event-stream")) {
        // 流式接收数据
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let receivedComplete = false;
        let streamError = null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n\n");
          buffer = lines.pop() || ""; // 保留最后一个不完整的行

          for (const line of lines) {
            if (line.startsWith("data: ")) {
              try {
                const data = JSON.parse(line.slice(6));
                
                if (data.type === "thinking") {
                  // 本地调试日志：观察流式分析是否持续推进、累计了几位红人
                  if (isDevelopment) {
                    try {
                      const currentCount = Array.isArray(data.data?.influencerAnalyses) ? data.data.influencerAnalyses.length : 0;
                      if (currentCount !== sseDebugRef.current.influencerCount) {
                        console.log(`[SSE] influencerAnalyses 累计更新: ${sseDebugRef.current.influencerCount} → ${currentCount}`);
                        sseDebugRef.current.influencerCount = currentCount;
                      }
                      const steps = Array.isArray(data.data?.browserSteps) ? data.data.browserSteps : [];
                      const analyzeStep = steps.find(s => s && s.id === 'analyze_match');
                      const analyzing = analyzeStep?.stats?.analyzing || null;
                      if (analyzing && analyzing !== sseDebugRef.current.analyzing) {
                        console.log(`[SSE] 开始/切换分析对象: @${analyzing}`);
                        sseDebugRef.current.analyzing = analyzing;
                        sseDebugRef.current.lastDetailLen = 0;
                      }
                      const detailLen = typeof analyzeStep?.detail === 'string' ? analyzeStep.detail.length : 0;
                      if (detailLen - sseDebugRef.current.lastDetailLen >= 800) {
                        console.log(`[SSE] analyze_match.detail 增长: ${sseDebugRef.current.lastDetailLen} → ${detailLen}`);
                        sseDebugRef.current.lastDetailLen = detailLen;
                      }
                    } catch (e) {
                      // ignore
                    }
                  }
                  // 更新思考过程（合并数据，保留 browserSteps、screenshots、influencerAnalyses）
                  applyChatDraft((prev) => {
                    const updated = [...prev];
                    if (updated[assistantMessageIndex]) {
                      const currentThinking = updated[assistantMessageIndex].thinking || {};
                      const newThinking = {
                        ...currentThinking,
                        ...data.data,
                        browserSteps: data.data.browserSteps !== undefined 
                          ? data.data.browserSteps 
                          : (currentThinking.browserSteps || []),
                        screenshots: data.data.screenshots !== undefined 
                          ? data.data.screenshots 
                          : (currentThinking.screenshots || []),
                        influencerAnalyses: data.data.influencerAnalyses !== undefined
                          ? (Array.isArray(data.data.influencerAnalyses)
                              ? data.data.influencerAnalyses.slice(-1)
                              : data.data.influencerAnalyses)
                          : (Array.isArray(currentThinking.influencerAnalyses)
                              ? currentThinking.influencerAnalyses.slice(-1)
                              : currentThinking.influencerAnalyses || []),
                      };
                      
                      if (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
                        if (data.data.influencerAnalyses?.length) {
                          console.log('[前端] 收到红人分析卡片更新:', data.data.influencerAnalyses.length);
                        }
                      }
                      
                      updated[assistantMessageIndex] = {
                        ...updated[assistantMessageIndex],
                        thinking: newThinking
                      };
                    }
                    return updated;
                  });

                  // 执行总览只显示工作实况提醒，避免卸载当前列表。
                  if (
                    isExecutionPhaseGlobal &&
                    currentSessionIdRef.current === sessionIdForChat
                  ) {
                    if (binComputerViewRef.current !== "live") {
                      setWorkLiveUnreadCount(prev => Math.min(prev + 1, 99));
                    }
                    if (
                      binComputerViewRef.current !== "overview" && !workLiveAutoSwitchedRef.current &&
                      !workLiveUserPinnedNonLiveRef.current
                    ) {
                      setBinComputerView("live");
                      setWorkLiveUnreadCount(0);
                      workLiveAutoSwitchedRef.current = true;
                    }
                  }
                } else if (data.type === "complete") {
                  receivedComplete = true;
                  const finalMessages = applyChatDraft((prev) => {
                    const updated = [...prev];
                    if (data.data.userMessage && data.data.assistantMessage) {
                      updated[assistantMessageIndex - 1] = data.data.userMessage;
                      updated[assistantMessageIndex] = data.data.assistantMessage;
                    } else if (updated[assistantMessageIndex]) {
                      const currentThinking = updated[assistantMessageIndex].thinking || {};
                      const finalThinking = data.data.thinking || {};
                      updated[assistantMessageIndex] = {
                        ...updated[assistantMessageIndex],
                        content: data.data.reply,
                        createdAt: chatMessageCompletedAt(),
                        thinking: {
                          ...currentThinking,
                          ...finalThinking,
                          browserSteps: finalThinking.browserSteps || currentThinking.browserSteps || [],
                          screenshots: finalThinking.screenshots || currentThinking.screenshots || [],
                          influencerAnalyses: (() => {
                            const merged = finalThinking.influencerAnalyses || currentThinking.influencerAnalyses || [];
                            return Array.isArray(merged) ? merged.slice(-1) : merged;
                          })(),
                        }
                      };
                    }
                    return updated;
                  });

                  const nextCtx = data.data.context;
                  if (nextCtx && currentSessionIdRef.current === sessionIdForChat) {
                    setContext(nextCtx);
                  }

                  const didModifyCampaign =
                    data.data.thinking?.toolCall?.toolName === "modify_campaign" ||
                    data.data.thinking?.subAgentResult?.action === "modify_campaign";
                  const cidForRefresh = nextCtx?.campaignId
                    ? String(nextCtx.campaignId)
                    : resolvedCampaignId
                      ? String(resolvedCampaignId)
                      : null;
                  if (
                    cidForRefresh &&
                    (nextCtx?.campaignId || didModifyCampaign) &&
                    currentSessionIdRef.current === sessionIdForChat
                  ) {
                    if (nextCtx?.campaignId) {
                      setResolvedCampaignId(cidForRefresh);
                      setResolvedCampaignStatus("running");
                    }
                    fetch(`/api/campaigns/${cidForRefresh}/report-config`, {
                      credentials: "include",
                    })
                      .then((r) => r.json())
                      .then((d) => {
                        if (d.success) setExecutionConfig(d);
                      })
                      .catch(() => {});
                  }

                  const ctxAfter = nextCtx;
                  if (
                    ctxAfter?.published ||
                    ctxAfter?.workflowState === "published" ||
                    ctxAfter?.campaignId
                  ) {
                    loadCampaignSessions({ silent: true }).catch(() => {});
                    refreshSessionCampaignFromDb(sessionIdForChat).catch(() => {});
                  }

                  if (finalMessages && data.data.assistantMessage) {
                    chatDraftsBySessionRef.current.delete(sessionIdForChat);
                  } else if (finalMessages) {
                    scheduleChatRoundPersist(
                      finalMessages,
                      ctxAfter || chatContext
                    );
                  }
                } else if (data.type === "error") {
                  streamError = data.data?.error || "对话请求失败。";
                }
              } catch (parseError) {
                console.error("解析SSE数据失败:", parseError);
              }
            }
          }
        }
        if (!receivedComplete) throw new Error(streamError || "对话连接中断，未收到完整回复。");
      } else {
        const data = await res.json();

        if (data && data.reply) {
          const finalMessages = applyChatDraft((prev) => {
            const updated = [...prev];
            if (data.userMessage && data.assistantMessage) {
              updated[assistantMessageIndex - 1] = data.userMessage;
              updated[assistantMessageIndex] = data.assistantMessage;
            } else if (updated[assistantMessageIndex]) {
              updated[assistantMessageIndex] = {
                ...updated[assistantMessageIndex],
                content: data.reply,
                createdAt: chatMessageCompletedAt(),
                thinking: data.thinking,
              };
            }
            return updated;
          });

          if (data.context && currentSessionIdRef.current === sessionIdForChat) {
            setContext(data.context);
          }

          const nextCtx = data.context;
          const didModifyCampaign =
            data.thinking?.toolCall?.toolName === "modify_campaign" ||
            data.thinking?.subAgentResult?.action === "modify_campaign";
          const cidForRefresh = nextCtx?.campaignId
            ? String(nextCtx.campaignId)
            : resolvedCampaignId
              ? String(resolvedCampaignId)
              : null;
          if (
            cidForRefresh &&
            (nextCtx?.campaignId || didModifyCampaign) &&
            currentSessionIdRef.current === sessionIdForChat
          ) {
            if (nextCtx?.campaignId) {
              setResolvedCampaignId(cidForRefresh);
              setResolvedCampaignStatus("running");
            }
            fetch(`/api/campaigns/${cidForRefresh}/report-config`, {
              credentials: "include",
            })
              .then((r) => r.json())
              .then((d) => {
                if (d.success) setExecutionConfig(d);
              })
              .catch(() => {});
            refreshSessionCampaignFromDb(sessionIdForChat).catch(() => {});
            loadCampaignSessions({ silent: true }).catch(() => {});
          }

          if (finalMessages && data.userMessage && data.assistantMessage) {
            // This pair is already in the authenticated session. Do not replace
            // the server history with a delayed browser snapshot.
            if (chatDraftsBySessionRef.current.get(sessionIdForChat) === finalMessages) {
              chatDraftsBySessionRef.current.delete(sessionIdForChat);
            }
          } else if (finalMessages) {
            scheduleChatRoundPersist(finalMessages, nextCtx || chatContext);
          }
        }
      }
    } catch (err) {
      console.error('[HomePage] 请求失败:', err);
      
      // 检查是否是网络错误或连接错误（可能是刷新页面导致的）
      const isNetworkError = err.name === 'TypeError' && 
                            /fetch|network|load failed/i.test(err.message || "");
      
      // 检查消息是否已经有内容（可能是从 localStorage 恢复的）
      const currentMessage = messages[assistantMessageIndex];
      const hasContent = Boolean(currentMessage?.content);
      
      // 如果是网络错误且消息已有内容，可能是刷新导致的，不显示错误
      if (isNetworkError && hasContent) {
        console.log('[HomePage] 检测到网络错误，但消息已有内容（可能是刷新页面），不显示错误');
        if (activeChatSessionRef.current === sessionIdForChat) {
          activeChatSessionRef.current = null;
        }
        activeChatSessionIdsRef.current.delete(sessionIdForChat);
        const currentStillLoading = activeChatSessionIdsRef.current.has(
          currentSessionIdRef.current
        );
        loadingRef.current = currentStillLoading;
        setLoading(currentStillLoading);
        return;
      }
      
      // 其他情况显示错误
      const patchAssistantError = (prev) => {
        const updated = [...prev];
        if (updated[assistantMessageIndex]) {
          const msgHasContent = Boolean(updated[assistantMessageIndex].content);
          if (!msgHasContent) {
            updated[assistantMessageIndex] = {
              ...updated[assistantMessageIndex],
              content: isNetworkError ? "对话连接中断，请稍后再试。" : err.message || "服务暂时出现问题，请稍后再试。",
              createdAt: chatMessageCompletedAt(),
            };
          }
        }
        return updated;
      };
      const draftMessages =
        chatDraftsBySessionRef.current.get(sessionIdForChat) ||
        (chatDraftRef.current?.sessionId === sessionIdForChat
          ? chatDraftRef.current.messages
          : null);
      if (draftMessages) {
        const updated = patchAssistantError(draftMessages);
        chatDraftsBySessionRef.current.set(sessionIdForChat, updated);
        if (chatDraftRef.current?.sessionId === sessionIdForChat) {
          chatDraftRef.current = { sessionId: sessionIdForChat, messages: updated };
        }
        if (
          currentSessionIdRef.current === sessionIdForChat &&
          messagesBoundSessionIdRef.current === sessionIdForChat
        ) {
          setMessages(updated);
        }
      } else {
        if (
          currentSessionIdRef.current === sessionIdForChat &&
          messagesBoundSessionIdRef.current === sessionIdForChat
        ) {
          setMessages(patchAssistantError);
        }
      }
    } finally {
      if (
        chatDraftRef.current?.sessionId &&
        chatDraftRef.current.sessionId === sessionIdForChat
      ) {
        chatDraftRef.current = null;
      }
      if (activeChatSessionRef.current === sessionIdForChat) {
        activeChatSessionRef.current = null;
      }
      activeChatSessionIdsRef.current.delete(sessionIdForChat);
      const currentStillLoading = activeChatSessionIdsRef.current.has(
        currentSessionIdRef.current
      );
      loadingRef.current = currentStillLoading;
      setLoading(currentStillLoading);
    }
  }

  // 获取状态描述
  const getStateDescription = (state) => {
    if (!state) return "未知状态";
    const stateMap = {
      "idle": "空闲状态",
      "step_1_product_info": "步骤 1 - 确认产品信息",
      "step_2_campaign_info": "步骤 2 - 确认 Campaign 信息",
      "step_3_influencer_profile": "步骤 3 - 确认红人画像",
      "step_4_content_requirement": "步骤 4 - 确认内容要求",
      "step_5_publish_confirm": "步骤 5 - 确认发布",
    };
    return stateMap[state] || state;
  };

  // 计算进度
  const calculateProgress = (currentState) => {
    const stateOrder = ["idle", "step_1_product_info", "step_2_campaign_info", "step_3_influencer_profile", "step_4_content_requirement", "step_5_publish_confirm"];
    const currentIndex = stateOrder.indexOf(currentState);
    if (currentIndex === -1 || currentIndex === 0) return { current: 0, total: 5, percentage: 0 };
    const total = stateOrder.length - 1; // 排除 idle
    return {
      current: currentIndex,
      total: total,
      percentage: Math.round((currentIndex / total) * 100)
    };
  };

  // 获取步骤状态（已完成/进行中/待执行）
  const getStepStatus = (stepIndex, totalSteps, isComplete) => {
    // 如果已经完成（有最终回复），所有步骤都是已完成
    if (isComplete) {
      return 'completed';
    }
    // 最后一步是进行中，之前的步骤是已完成
    if (stepIndex === totalSteps - 1) {
      return 'running';
    }
    return 'completed';
  };

  // 术语映射：将技术术语转换为业务语言
  const translateToBusinessLanguage = (agent, action, result) => {
    const mapping = {
      "BinAgent-意图识别": {
        icon: "🔍",
        title: "分析需求",
        description: (result) => {
          if (result?.needTool) {
            const toolNames = {
              'product_info_agent': '提取产品信息',
              'campaign_info_agent': '收集投放信息',
              'influencer_profile_agent': '推荐红人',
              'content_requirement_agent': '生成内容脚本',
              'campaign_publish_agent': '汇总并确认发布'
            };
            return `已识别：需要${toolNames[result.toolName] || '处理'}`;
          }
          return "正在理解您的需求...";
        }
      },
      "AgentRouter-路由决策": {
        icon: "🔄",
        title: "处理中",
        description: (result) => {
          if (typeof result === 'string' && result.includes('product_info_agent')) return "准备提取产品信息...";
          if (typeof result === 'string' && result.includes('campaign_info_agent')) return "准备收集投放信息...";
          return "正在处理...";
        }
      },
      "ProductInfoAgent-提取产品信息": {
        icon: "📦",
        title: "提取产品信息",
        description: "正在从产品链接提取信息..."
      },
      "ProductInfoAgent-确认产品信息": {
        icon: "✅",
        title: "确认产品信息",
        description: "正在检测您是否确认产品信息..."
      },
      "CampaignInfoAgent-收集Campaign信息": {
        icon: "📊",
        title: "收集投放信息",
        description: "正在从您的消息中提取投放信息..."
      },
      "InfluencerProfileAgent-推荐红人画像和账户": {
        icon: "👥",
        title: "推荐红人",
        description: "正在基于产品信息和投放信息推荐合适的红人..."
      },
      "ContentRequirementAgent-生成内容脚本": {
        icon: "✍️",
        title: "生成内容脚本",
        description: "正在生成内容脚本要求和参考视频..."
      },
      "CampaignPublishAgent-汇总并确认发布": {
        icon: "📋",
        title: "汇总信息",
        description: "正在汇总所有信息并确认发布..."
      },
      "AgentRouter-状态更新": {
        icon: "➡️",
        title: "步骤完成",
        description: (result) => result || "进入下一步"
      },
      "AgentRouter-状态自动更新": {
        icon: "➡️",
        title: "自动推进",
        description: (result) => result || "状态自动更新"
      },
      "AgentRouter-引导消息": {
        icon: "💡",
        title: "引导提示",
        description: "检测到引导消息，保持当前状态"
      },
      "BinAgent-直接回复": {
        icon: "💬",
        title: "直接回复",
        description: "无需调用工具，直接回复您"
      }
    };

    const key = `${agent}-${action}`;
    const mapped = mapping[key];
    
    if (mapped) {
      return {
        ...mapped,
        description: typeof mapped.description === 'function' 
          ? mapped.description(result) 
          : mapped.description
      };
    }

    // 默认返回
    return {
      icon: "⚙️",
      title: action,
      description: typeof result === 'string' ? result : "处理中..."
    };
  };

  // 渲染消息内容，支持图片显示
  function renderMessageContent(content) {
    if (!content) return content;
    
    // 同时匹配图片标记 [IMAGE:url]、Markdown 链接 [text](url) 和红人账户标记 [INFLUENCER:...]
    const imageRegex = /\[IMAGE:(.+?)\]/g;
    const linkRegex = /\[([^\]]+)\]\(([^)]+)\)/g;
    // 红人邮件附件标记：[VIDEO:url|文件名] / [FILE:url|文件名]（文件名可省略）
    const inboundAttachmentRegex = /\[(VIDEO|FILE):([^\]|]+)(?:\|([^\]]*))?\]/g;
    // 使用更宽松的正则，允许空值和特殊字符，使用非贪婪匹配
    // 格式: [INFLUENCER:avatar:url:platform:id:name:followers:views:reason:isRecommended:analysis]
    const influencerRegex = /\[INFLUENCER:([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^\]]*?)\]/g;
    const execInfluencerRegex = /\[EXEC:@([\w.\u4e00-\u9fa5_-]+)\]/g;
    const parts = [];
    let lastIndex = 0;
    let partIndex = 0;
    
    // 收集所有匹配项（图片、链接和红人账户）
    const matches = [];
    
    // 匹配图片
    let match;
    while ((match = imageRegex.exec(content)) !== null) {
      matches.push({
        type: 'image',
        index: match.index,
        length: match[0].length,
        url: match[1],
        fullMatch: match[0]
      });
    }

    // 匹配红人邮件附件（视频 / 文档）
    inboundAttachmentRegex.lastIndex = 0;
    while ((match = inboundAttachmentRegex.exec(content)) !== null) {
      matches.push({
        type: "inboundAttachment",
        index: match.index,
        length: match[0].length,
        kind: match[1] === "VIDEO" ? "video" : "file",
        url: match[2],
        filename: match[3] || "",
        fullMatch: match[0],
      });
    }
    
    // 匹配链接
    linkRegex.lastIndex = 0; // 重置正则
    while ((match = linkRegex.exec(content)) !== null) {
      matches.push({
        type: 'link',
        index: match.index,
        length: match[0].length,
        text: match[1],
        url: match[2],
        fullMatch: match[0]
      });
    }
    
    // 匹配可点击跳转执行看板的红人 @username
    execInfluencerRegex.lastIndex = 0;
    while ((match = execInfluencerRegex.exec(content)) !== null) {
      matches.push({
        type: "execInfluencer",
        index: match.index,
        length: match[0].length,
        username: match[1],
        fullMatch: match[0],
      });
    }

    // 匹配红人账户
    influencerRegex.lastIndex = 0; // 重置正则
    while ((match = influencerRegex.exec(content)) !== null) {
      matches.push({
        type: 'influencer',
        index: match.index,
        length: match[0].length,
        avatar: match[1],
        profileUrl: match[2],
        platform: match[3],
        id: match[4],
        name: match[5],
        followers: match[6],
        views: match[7],
        reason: match[8],
        isRecommended: match[9] === '1' ? true : (match[9] === '0' ? false : null),
        analysis: match[10] ? match[10].replace(/；/g, ':') : null, // 恢复冒号
        fullMatch: match[0]
      });
    }
    
    // 按索引排序
    matches.sort((a, b) => a.index - b.index);
    
    // 分离influencer匹配和其他匹配
    const influencerMatches = matches.filter(m => m.type === 'influencer');
    const otherMatches = matches.filter(m => m.type !== 'influencer');
    
    // 先处理非influencer的匹配
    for (const match of otherMatches) {
      // 添加匹配前的文本
      if (match.index > lastIndex) {
        const text = content.substring(lastIndex, match.index);
        if (text) {
          parts.push(
            <span key={`text-${partIndex++}`}>{text}</span>
          );
        }
      }
      
      if (match.type === 'image') {
        // 处理图片
        const imageUrl = match.url;
        const imageKey = `img-${partIndex++}`;
        const hasError = imageErrors[imageUrl];
        
        parts.push(
          <div
            key={`img-wrapper-${imageKey}`}
            style={{
              marginTop: 12,
              marginBottom: 12,
              display: "flex",
              justifyContent: "center",
              flexDirection: "column",
              alignItems: "center"
            }}
          >
            {!hasError ? (
              <img
                key={imageKey}
                src={imageUrl}
                alt="红人头像"
                loading="lazy"
                style={{
                  maxWidth: "100%",
                  maxHeight: "700px",
                  borderRadius: 12,
                  display: "block",
                  objectFit: "contain",
                  boxShadow: "0 4px 12px rgba(0,0,0,0.2)",
                  backgroundColor: "rgba(255,255,255,0.05)"
                }}
                onError={(e) => {
                  const img = e.target;
                  const failedUrl = img.src;
                  
                  console.error(`[Image] 图片加载失败:`, {
                    url: failedUrl,
                    naturalWidth: img.naturalWidth,
                    naturalHeight: img.naturalHeight,
                    complete: img.complete
                  });
                  
                  if (failedUrl.startsWith("http://") && !failedUrl.startsWith("https://")) {
                    const httpsUrl = failedUrl.replace("http://", "https://");
                    console.log(`[Image] 尝试使用 HTTPS 版本: ${httpsUrl}`);
                    img.src = httpsUrl;
                    return;
                  }
                  
                  setImageErrors(prev => ({ ...prev, [failedUrl]: true }));
                }}
                onLoad={() => {
                  console.log("图片加载成功:", imageUrl);
                }}
              />
            ) : (
              <div
                style={{
                  color: "#6B7280",
                  fontSize: 12,
                  padding: "8px 12px",
                  textAlign: "center",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4
                }}
              >
                <div>图片加载失败</div>
                <a
                  href={imageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    color: "#3B82F6",
                    fontSize: 11,
                    textDecoration: "underline",
                    cursor: "pointer"
                  }}
                  onClick={(e) => e.stopPropagation()}
                >
                  在新窗口打开
                </a>
              </div>
            )}
          </div>
        );
      } else if (match.type === 'link') {
        // 处理链接
        parts.push(
          <a
            key={`link-${partIndex++}`}
            href={match.url}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              color: "#3B82F6",
              textDecoration: "underline",
              cursor: "pointer",
              fontWeight: 500
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {match.text}
          </a>
        );
      } else if (match.type === "execInfluencer") {
        parts.push(
          <button
            key={`exec-influencer-${partIndex++}`}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void focusExecutionInfluencer(match.username);
            }}
            style={{
              color: "#4F46E5",
              fontWeight: 600,
              background: "none",
              border: "none",
              padding: 0,
              cursor: "pointer",
              fontSize: "inherit",
              fontFamily: "inherit",
              lineHeight: "inherit",
            }}
          >
            @{match.username}
          </button>
        );
      } else if (match.type === "inboundAttachment") {
        if (match.kind === "video") {
          parts.push(
            <div
              key={`inbound-video-${partIndex++}`}
              style={{ marginTop: 12, marginBottom: 12 }}
            >
              <video
                src={match.url}
                controls
                preload="metadata"
                style={{
                  display: "block",
                  maxWidth: "100%",
                  maxHeight: 420,
                  borderRadius: 12,
                  backgroundColor: "rgba(0,0,0,0.04)",
                }}
              />
              {match.filename ? (
                <div style={{ marginTop: 4, fontSize: 12, color: "#6B7280" }}>
                  {match.filename}
                </div>
              ) : null}
            </div>
          );
        } else {
          const idMatch = String(match.url || "").match(
            /\/inbound-attachments\/(\d+)/
          );
          const attachmentId = idMatch ? Number(idMatch[1]) : null;
          parts.push(
            <div
              key={`inbound-file-${partIndex++}`}
              style={{ marginTop: 8, marginBottom: 8, maxWidth: "100%" }}
            >
              <InboundAttachmentCard
                attachment={{
                  inboundAttachmentId: attachmentId,
                  filename: match.filename || null,
                }}
              />
            </div>
          );
        }
      }
      
      lastIndex = match.index + match.length;
    }
    
    // 单独处理influencer匹配 - 渲染为表格形式
    if (influencerMatches.length > 0) {
      // 找到第一个influencer匹配前的文本
      const firstInfluencerIndex = influencerMatches[0].index;
      if (firstInfluencerIndex > lastIndex) {
        const text = content.substring(lastIndex, firstInfluencerIndex);
        if (text) {
          parts.push(
            <span key={`text-${partIndex++}`}>{text}</span>
          );
        }
      }
      
      // 平台图标组件
      const TikTokIcon = () => (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
          <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64 2.93 2.93 0 0 1 .88.13V9.4a6.84 6.84 0 0 0-1-.05A6.33 6.33 0 0 0 5 20.1a6.34 6.34 0 0 0 10.86-4.43v-7a8.16 8.16 0 0 0 4.77 1.52v-3.4a4.85 4.85 0 0 1-1-.1z"/>
        </svg>
      );
      
      const InstagramIcon = () => (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
          <path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z"/>
        </svg>
      );

      const YouTubeIcon = () => (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
          <path d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8zM9.6 15.6V8.4L15.8 12l-6.2 3.6z"/>
        </svg>
      );

      const XIcon = () => (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
          <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z"/>
        </svg>
      );
      
      // 渲染表格容器
      parts.push(
        <div
          key={`influencer-table-${partIndex++}`}
          style={{
            marginTop: 16,
            marginBottom: 16,
            backgroundColor: "#FFFFFF",
            borderRadius: 12,
            border: "1px solid #E5E7EB",
            overflow: "hidden",
            boxShadow: "0 1px 3px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.06)"
          }}
        >
          {/* 表头行 */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "60px 1fr 120px 120px 1fr",
              gap: 16,
              padding: "12px 16px",
              backgroundColor: "#F3F4F6",
              borderBottom: "1px solid #E5E7EB",
              alignItems: "center",
              fontSize: 13,
              fontWeight: 600,
              color: "#1F2937"
            }}
          >
            <div></div> {/* 头像列 */}
            <div>用户名</div>
            <div>粉丝量</div>
            <div>播放量</div>
            <div>是否推荐</div>
            <div>推荐理由</div>
          </div>
          
          {/* 数据行 */}
          {influencerMatches.map((match, idx) => {
            const avatarUrl = match.avatar;
            const hasAvatarError = avatarUrl && imageErrors[avatarUrl];
            const platform = match.platform || 'TikTok';
            
            return (
              <div
                key={`influencer-row-${idx}`}
                style={{
                  display: "grid",
                  gridTemplateColumns: "60px 1fr 120px 120px 100px 1fr",
                  gap: 16,
                  padding: "12px 16px",
                  borderBottom: idx < influencerMatches.length - 1 ? "1px solid #E5E7EB" : "none",
                  alignItems: "center",
                  fontSize: 13,
                  backgroundColor: match.isRecommended === true ? "#F0FDF4" : (match.isRecommended === false ? "#FEF2F2" : "#FFFFFF")
                }}
              >
                {/* 头像 */}
                <div style={{ flexShrink: 0 }}>
                  {avatarUrl && !hasAvatarError ? (
                    <img
                      src={avatarUrl}
                      alt={match.name || match.id}
                      style={{
                        width: 48,
                        height: 48,
                        borderRadius: "50%",
                        objectFit: "cover",
                        border: "2px solid #E5E7EB"
                      }}
                      onError={(e) => {
                        const failedUrl = e.target.src;
                        if (failedUrl.startsWith("http://") && !failedUrl.startsWith("https://")) {
                          e.target.src = failedUrl.replace("http://", "https://");
                          return;
                        }
                        setImageErrors(prev => ({ ...prev, [failedUrl]: true }));
                      }}
                    />
                  ) : (
                    <div
                      style={{
                        width: 48,
                        height: 48,
                        borderRadius: "50%",
                        backgroundColor: "#F3F4F6",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "#6B7280",
                        fontSize: 18
                      }}
                    >
                      {match.name ? match.name.charAt(0).toUpperCase() : "?"}
                    </div>
                  )}
                </div>
                
                {/* 用户名（可点击，带平台图标） */}
                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <div style={{ 
                    color: platform === 'X' ? 'rgba(29,155,240,0.9)' : platform === 'TikTok' ? 'rgba(255,0,80,0.9)' : platform === 'YouTube' ? 'rgba(255,0,0,0.9)' : 'rgba(225,48,108,0.9)',
                    display: "flex",
                    alignItems: "center"
                  }}>
                    {platform === 'X' ? <XIcon /> : platform === 'TikTok' ? <TikTokIcon /> : platform === 'YouTube' ? <YouTubeIcon /> : <InstagramIcon />}
                  </div>
                  <a
                    href={match.profileUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      color: "#3B82F6",
                      textDecoration: "none",
                      fontWeight: 500,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis"
                    }}
                    onClick={(e) => e.stopPropagation()}
                    onMouseEnter={(e) => {
                      e.target.style.textDecoration = "underline";
                    }}
                    onMouseLeave={(e) => {
                      e.target.style.textDecoration = "none";
                    }}
                  >
                    {match.name || match.id}
                  </a>
                </div>
                
                {/* 粉丝量 */}
                <div style={{ color: "#1F2937" }}>
                  {match.followers}
                </div>
                
                {/* 播放量 */}
                <div style={{ color: "#1F2937" }}>
                  {match.views}
                </div>
                
                {/* 是否推荐 */}
                <div style={{ 
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center"
                }}>
                  {match.isRecommended === true ? (
                    <span style={{
                      padding: "4px 8px",
                      borderRadius: 4,
                      backgroundColor: "#10B981",
                      color: "#FFFFFF",
                      fontSize: 11,
                      fontWeight: 600
                    }}>
                      ✓ 推荐
                    </span>
                  ) : match.isRecommended === false ? (
                    <span style={{
                      padding: "4px 8px",
                      borderRadius: 4,
                      backgroundColor: "#EF4444",
                      color: "#FFFFFF",
                      fontSize: 11,
                      fontWeight: 600
                    }}>
                      ✗ 不推荐
                    </span>
                  ) : (
                    <span style={{
                      padding: "4px 8px",
                      borderRadius: 4,
                      backgroundColor: "#9CA3AF",
                      color: "#FFFFFF",
                      fontSize: 11,
                      fontWeight: 600
                    }}>
                      ? 未分析
                    </span>
                  )}
                </div>
                
                {/* 推荐理由 */}
                <div style={{ 
                  color: "#6B7280", 
                  lineHeight: 1.4,
                  minWidth: 0
                }}>
                  {match.reason}
                  {match.analysis && (
                    <details style={{ marginTop: 4 }}>
                      <summary style={{ 
                        cursor: "pointer", 
                        color: "#3B82F6",
                        fontSize: 11
                      }}>
                        查看详细分析
                      </summary>
                      <div
                        style={{
                        marginTop: 8,
                        padding: 8,
                        backgroundColor: "#F9FAFB",
                        borderRadius: 4,
                        fontSize: 11,
                        color: "#4B5563",
                        }}
                      >
                        <SafeMarkdown style={{ fontSize: 11, color: "#4B5563", lineHeight: 1.65 }}>
                        {match.analysis}
                        </SafeMarkdown>
                      </div>
                    </details>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      );
      
      // 更新lastIndex到最后一个influencer匹配之后
      const lastInfluencerMatch = influencerMatches[influencerMatches.length - 1];
      lastIndex = lastInfluencerMatch.index + lastInfluencerMatch.length;
    }
    
    // 添加剩余文本
    if (lastIndex < content.length) {
      const remainingText = content.substring(lastIndex);
      if (remainingText) {
        parts.push(
          <span key={`text-${partIndex++}`}>{remainingText}</span>
        );
      }
    }
    
    // 如果没有匹配项，直接返回原文本
    if (parts.length === 0) {
      return content;
    }
    
    // 返回 React Fragment
    return <>{parts}</>;
  }

  // 清除对话和上下文（可选功能）
  function handleClear() {
    if (typeof window !== "undefined" && confirm("确定要清除所有对话记录吗？")) {
      setMessages(defaultMessage);
      setContext({ workflowState: "idle" }); // 重置为初始状态
      setImageErrors({});
      clearChatPersistenceKeys();
    }
  }

  // 判断是否为空状态：未选中任何会话且只有初始欢迎消息时显示欢迎页；选中了草稿/已发布会话则始终显示对话+执行界面
  const isEmptyState =
    !currentSessionId &&
    messages.length === 1 &&
    messages[0].role === "assistant" &&
    messages[0].name === "Bin";

  // 仅执行阶段展示「Bin的电脑」；发布/对话阶段中间栏占满（对话框居中）
  const showBinComputerPanel = !isEmptyState && showBinComputerPanelEffective;

  // 新建一条服务端草稿并进入对话区（不再进入无会话的欢迎顶栏页）
  async function createDraftSessionAndActivate() {
    const createRes = await fetch("/api/sessions", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "新 Campaign",
        messages: defaultMessage.map((m) => ({ ...m })),
        context: { workflowState: "idle" },
        status: "draft",
      }),
    });
    const createData = await createRes.json();
    if (!createData.success) {
      throw new Error(createData.error || "创建草稿失败");
    }
    setCurrentSessionId(createData.session.id);
    messagesBoundSessionIdRef.current = createData.session.id;
    if (currentSessionId) {
      inputDraftBySessionRef.current.set(currentSessionId, input);
      pendingAttachmentsBySessionRef.current.set(currentSessionId, pendingChatAttachments);
    }
    const bundle = await fetchSessionBundleFromServer(createData.session.id);
    const nextMessages = bundle.messages;
    const nextContext = bundle.context;
    currentSessionCreatedAtRef.current = bundle.createdAt || createData.session.createdAt || null;
    setMessages(nextMessages);
    setContext(nextContext);
    setPendingChatAttachments([]);
    setInput("");
    forceScrollToBottomRef.current = true;
    shouldAutoScrollRef.current = true;
    rememberSessionPersistBaseline(
      sessionPersistSnapshotRef,
      createData.session.id,
      nextMessages,
      nextContext
    );
    setImageErrors({});
    setSidebarCollapsed(false);
    await loadCampaignSessions({ silent: true });
  }

  // 发布 Campaign：先按需保存当前草稿，再创建并进入新草稿
  const handleCreateNewSession = async () => {
    try {
      const prevSessionId = currentSessionIdRef.current || currentSessionId;
      if (prevSessionId && !isEmptyState) {
        await saveCurrentSession({
          sessionId: prevSessionId,
          messages,
          context,
          force: true,
        });
      }
      await createDraftSessionAndActivate();
    } catch (error) {
      console.error("[HomePage] 处理发布 Campaign 点击失败:", error);
      window.alert(error?.message || "创建失败");
    }
  };

  // 切换到指定会话（skipSave：当前会话已删除等情况，勿对已失效 id 执行 PUT）
  const handleSwitchSession = async (sessionId, opts = {}) => {
    const skipSave = Boolean(opts.skipSave);
    if (sessionId === currentSessionId) return;

    const reqId = ++switchSessionRequestRef.current;
    const prevMessagesBoundSessionId = messagesBoundSessionIdRef.current;
    // 使旧 session 的 campaign 解析请求立即失效，避免切换期间把目标 campaign 改回旧值。
    resolveCampaignRequestRef.current += 1;
    resolveCampaignSessionRef.current = sessionId;
    setMessages(cloneWelcomeMessages());
    messagesBoundSessionIdRef.current = null;
    loadingRef.current = activeChatSessionIdsRef.current.has(sessionId);
    setLoading(activeChatSessionIdsRef.current.has(sessionId));

    setKeywordWorkNotes([]);
    keywordWorkNotesCampaignRef.current = null;
    keywordWorkNotesSessionRef.current = sessionId;

    const pub = publishedSessions.find((s) => s.id === sessionId);
    if (
      pub?.campaignId &&
      isExecutionUiCampaignStatus(pub.campaignStatus || "running")
    ) {
      const nextCampaignId = String(pub.campaignId);
      for (const request of executionRequestRef.current.values()) {
        request.controller.abort();
      }
      executionRequestRef.current.clear();
      analyzedRequestRef.current?.abort();
      executionPagingInFlightRef.current = false;
      analyzedPagingInFlightRef.current = false;
      executionLocateAbortRef.current?.abort();
      executionLocateAbortRef.current = null;
      executionLocateStageRef.current = null;
      executionLocateSubtabRef.current = null;
      pendingFocusExecutionUsernameRef.current = null;
      setExecutionLocateState(null);
      setHighlightExecutionUsername(null);
      resolvedCampaignIdRef.current = nextCampaignId;
      executionCampaignSessionRef.current = sessionId;
      setResolvedCampaignId(nextCampaignId);
      setResolvedCampaignStatus(pub.campaignStatus || "running");
      setExecutionStatus(executionCacheRef.current.get(nextCampaignId)?.data || null);
      setExecutionError(null);
      setExecutionLoading(!executionCacheRef.current.has(nextCampaignId));
    } else {
      resolvedCampaignIdRef.current = null;
      executionCampaignSessionRef.current = sessionId;
      setResolvedCampaignId(null);
      setResolvedCampaignStatus(null);
      setExecutionStatus(null);
      setExecutionLoading(false);
    }

    const prevSessionId = currentSessionId;
    const prevMessages = messages;
    const prevContext = context;

    sessionSwitchingRef.current = true;

    if (prevSessionId) {
      pendingAttachmentsBySessionRef.current.set(prevSessionId, pendingChatAttachments);
      inputDraftBySessionRef.current.set(prevSessionId, input);
      if (prevMessagesBoundSessionId === prevSessionId) {
        try {
          const prevMsgsJson = JSON.stringify(
            stripNonChatMessages(sortSessionMessagesByTime(prevMessages)).slice(-50)
          );
          writeSessionScopedItem(STORAGE_KEY_MESSAGES, prevSessionId, prevMsgsJson);
          writeSessionScopedItem(
            STORAGE_KEY_CONTEXT,
            prevSessionId,
            JSON.stringify(prevContext)
          );
        } catch (e) {
          console.warn("[HomePage] 切换前写入分桶缓存失败:", e);
        }
      }
    }

    try {
      const response = await fetch(`/api/sessions/${sessionId}`, { credentials: 'include' });
      const data = await response.json();
      if (reqId !== switchSessionRequestRef.current) return;
      if (!data.success || !data.session) {
        console.error('[HomePage] 切换会话失败:', data?.error || data);
        return;
      }

      const loadedMessages = Array.isArray(data.session.messages)
        ? data.session.messages
        : defaultMessage;
      const loadedContext = data.session.context || { workflowState: 'idle' };
      const sessionCreatedAt = data.session.createdAt || null;
      const normalized = normalizeLoadedSessionMessages(
        loadedMessages,
        sessionCreatedAt,
        data.session.title || null
      );
      const activeDraftMessages = chatDraftsBySessionRef.current.get(sessionId);
      const messagesForSession = activeDraftMessages || normalized;

      setCurrentSessionId(sessionId);
      setMessages(messagesForSession);
      setContext(loadedContext);
      messagesBoundSessionIdRef.current = sessionId;
      loadingRef.current = activeChatSessionIdsRef.current.has(sessionId);
      setLoading(activeChatSessionIdsRef.current.has(sessionId));
      currentSessionCreatedAtRef.current = sessionCreatedAt;
      setPendingChatAttachments(
        pendingAttachmentsBySessionRef.current.get(sessionId) || []
      );
      setInput(inputDraftBySessionRef.current.get(sessionId) || "");
      forceScrollToBottomRef.current = true;
      shouldAutoScrollRef.current = true;
      setWorkLiveThinking({ ...EMPTY_WORK_LIVE_THINKING });
      rememberSessionPersistBaseline(
        sessionPersistSnapshotRef,
        sessionId,
        messagesForSession,
        loadedContext
      );

      if (!skipSave && prevSessionId) {
        void saveCurrentSession({
          sessionId: prevSessionId,
          messages: prevMessages,
          context: prevContext,
          reloadSessions: false,
        });
      }
    } catch (error) {
      if (reqId === switchSessionRequestRef.current) {
        console.error('[HomePage] 切换会话失败:', error);
      }
    } finally {
      if (reqId === switchSessionRequestRef.current) {
        sessionSwitchingRef.current = false;
      }
    }
  };

  // 删除会话
  const handleDeleteSession = async (sessionId, e) => {
    if (e?.stopPropagation) e.stopPropagation();
    setSessionRowMenuId((open) => (open === sessionId ? null : open));
    
    if (!confirm('确定要删除这个草稿吗？')) return;
    
    try {
      const response = await fetch(`/api/sessions/${sessionId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      let data = {};
      try {
        data = await response.json();
      } catch {
        data = {};
      }
      if (!response.ok || !data.success) {
        const msg = data.error || data.message || `删除失败（HTTP ${response.status}）`;
        console.error('[HomePage] 删除草稿未成功:', msg);
        window.alert(msg);
        return;
      }
      const wasCurrent = sessionId === currentSessionId;
      const lists = await loadCampaignSessions();
      if (wasCurrent && lists.ok) {
        const nextId = lists.drafts[0]?.id || lists.published[0]?.id;
        if (nextId) {
          await handleSwitchSession(nextId, { skipSave: true });
        } else {
          await createDraftSessionAndActivate();
        }
      } else if (wasCurrent && !lists.ok) {
        try {
          await createDraftSessionAndActivate();
        } catch (_) {
        setCurrentSessionId(null);
        setMessages(defaultMessage);
          setContext({ workflowState: "idle" });
      }
      }
    } catch (error) {
      console.error('[HomePage] 删除会话失败:', error);
      window.alert(error?.message || '删除请求异常，请稍后重试');
    }
  };

  const handleDeletePublishedSession = async (sessionId, e) => {
    if (e?.stopPropagation) e.stopPropagation();
    setSessionRowMenuId((open) => (open === sessionId ? null : open));

    if (!confirm('确定要删除这个已发布的 Campaign 吗？删除后不可恢复。')) return;

    try {
      const response = await fetch(`/api/sessions/${sessionId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      let data = {};
      try {
        data = await response.json();
      } catch {
        data = {};
      }
      if (!response.ok || !data.success) {
        const msg = data.error || data.message || `删除失败（HTTP ${response.status}）`;
        console.error('[HomePage] 删除已发布 campaign 未成功:', msg);
        window.alert(msg);
        return;
      }
      const wasCurrent = sessionId === currentSessionId;
      const lists = await loadCampaignSessions();
      if (wasCurrent && lists.ok) {
        const nextId = lists.drafts[0]?.id || lists.published[0]?.id;
        if (nextId) {
          await handleSwitchSession(nextId, { skipSave: true });
        } else {
          await createDraftSessionAndActivate();
        }
      } else if (wasCurrent && !lists.ok) {
        try {
          await createDraftSessionAndActivate();
        } catch (_) {
        setCurrentSessionId(null);
        setMessages(defaultMessage);
          setContext({ workflowState: "idle" });
      }
      }
    } catch (error) {
      console.error('[HomePage] 删除已发布 campaign 失败:', error);
      window.alert(error?.message || '删除请求异常，请稍后重试');
    }
  };

  const cancelRenameSession = () => {
    setRenamingSessionId(null);
    setRenameInputValue("");
    renameBaselineRef.current = { id: null, title: "" };
  };

  const beginRenameSession = (sessionId, currentTitle) => {
    setSessionRowMenuId(null);
    const t = currentTitle || "";
    renameBaselineRef.current = { id: sessionId, title: t };
    renameValueRef.current = t;
    setRenamingSessionId(sessionId);
    setRenameInputValue(t);
  };

  const commitRenameSession = async (sessionId) => {
    if (!sessionId || renamingSessionIdRef.current !== sessionId) return;
    const baseline = renameBaselineRef.current;
    const title = String(renameValueRef.current || "").trim();
    if (!title) {
      window.alert("标题不能为空");
      if (baseline.id === sessionId) {
        setRenameInputValue(baseline.title);
        renameValueRef.current = baseline.title;
      }
      requestAnimationFrame(() => renameInputRef.current?.focus());
      return;
    }
    if (baseline.id === sessionId && baseline.title === title) {
      cancelRenameSession();
      return;
    }
    try {
      const response = await fetch(`/api/sessions/${sessionId}`, {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) {
        window.alert(data.error || `重命名失败（HTTP ${response.status}）`);
        return;
      }
      const session = data.session;
      const newTitle = session?.title ?? title;
      const updatedAt = session?.updatedAt ?? null;
      setCampaignSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId ? { ...s, title: newTitle, ...(updatedAt ? { updatedAt } : {}) } : s
        )
      );
      setPublishedSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId ? { ...s, title: newTitle, ...(updatedAt ? { updatedAt } : {}) } : s
        )
      );
      cancelRenameSession();
    } catch (error) {
      console.error("[HomePage] 重命名会话失败:", error);
      window.alert(error?.message || "重命名请求异常，请稍后重试");
    }
  };

  const onRenameInputKeyDown = (e, sessionId) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void commitRenameSession(sessionId);
    } else if (e.key === "Escape") {
      e.preventDefault();
      ignoreRenameBlurRef.current = true;
      cancelRenameSession();
      queueMicrotask(() => {
        ignoreRenameBlurRef.current = false;
      });
    }
  };

  const onRenameInputBlur = (sessionId) => {
    if (ignoreRenameBlurRef.current) return;
    void commitRenameSession(sessionId);
  };

  const resetSessionForAccountChange = () => {
    clearChatPersistenceKeys();
    setCurrentSessionId(null);
    setMessages(cloneWelcomeMessages());
    setContext({ workflowState: "idle" });
    setImageErrors({});
  };

  const handleLogout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
    } catch (_) {
      /* ignore */
    }
    cancelRenameSession();
    setSessionRowMenuId(null);
    setAccountMenuOpen(false);
    setSwitchPanelOpen(false);
    setSwitchQuery("");
    setRechargeModalOpen(false);
    setAdminAccountPanelOpen(false);
    setAuthUser(null);
    setCurrentSessionId(null);
    clearChatPersistenceKeys();
    setMessages(cloneWelcomeMessages());
    setContext({ workflowState: "idle" });
    setCampaignSessions([]);
    setPublishedSessions([]);
  };

  const applySwitchUser = async (data) => {
    if (!data?.user) return;
    setAuthUser(data.user);
    setSwitchPanelOpen(false);
    setSwitchQuery("");
    setAccountMenuOpen(false);
    resetSessionForAccountChange();
    await loadCampaignSessions();
  };

  const handleSwitchToUser = async (advertiserUserId) => {
    try {
      const res = await fetch("/api/admin/switch", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ advertiserUserId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!data.success) {
        window.alert(data.error || "切换失败");
        return;
      }
      await applySwitchUser(data);
    } catch (err) {
      window.alert(err?.message || "切换失败");
    }
  };

  const handleSwitchReset = async () => {
    try {
      const res = await fetch("/api/admin/switch/reset", {
        method: "POST",
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!data.success) {
        window.alert(data.error || "切回失败");
        return;
      }
      await applySwitchUser(data);
    } catch (err) {
      window.alert(err?.message || "切回失败");
    }
  };

  const submitLogin = async (e) => {
    e.preventDefault();
    setLoginBusy(true);
    setLoginErr("");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          companyName: loginCompany.trim(),
          username: loginUser.trim(),
          password: loginPass,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!data.success) {
        setLoginErr(data.error || "登录失败");
        setLoginBusy(false);
        return;
      }
      setAuthUser(data.user);
      setLoginPass("");
      setLoginBusy(false);
      setLoginOpen(false);
      // 换账号登录：勿沿用浏览器里上一用户的会话 id / 超长 messages（会导致 POST /api/sessions 失败或误用他人会话）
      clearChatPersistenceKeys();
      setCurrentSessionId(null);
      setMessages(cloneWelcomeMessages());
      setContext({ workflowState: "idle" });
      setImageErrors({});
      await loadCampaignSessions();
      const pending = pendingSendRef.current;
      pendingSendRef.current = null;
      if (pending) {
        await runChatSend(pending);
      }
    } catch (err) {
      setLoginErr(err?.message || "网络错误");
      setLoginBusy(false);
    }
  };

  // 快捷功能按钮点击处理
  function handleQuickAction(action) {
    let prompt = "";
    switch (action) {
      case "publish":
        // 发布 Campaign = 创建新会话
        handleCreateNewSession();
        return;
      case "modify":
        prompt = "我想修改已发布的campaign";
        break;
      case "speed":
        prompt = "我想调整campaign的执行速度";
        break;
      default:
        return;
    }
    setInput(prompt);
    // 自动聚焦到输入框
    setTimeout(() => {
      const textarea = document.querySelector("textarea");
      if (textarea) {
        textarea.focus();
        textarea.setSelectionRange(prompt.length, prompt.length);
      }
    }, 100);
  }

  // 处理拖拽调整宽度
  const handleMouseDown = (e) => {
    isResizingRef.current = true;
    resizeStartXRef.current = e.clientX;
    resizeStartWidthRef.current = middlePanelWidth;
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    e.preventDefault();
  };

  const handleMouseMove = (e) => {
    if (!isResizingRef.current) return;
    const deltaX = e.clientX - resizeStartXRef.current;
    const sidebarGutter =
      showCampaignSidebar ? (sidebarCollapsed ? 48 : 240) : 0;
    const containerWidth = window.innerWidth - sidebarGutter;
    const deltaPercent = (deltaX / containerWidth) * 100;
    const newWidth = Math.max(30, Math.min(70, resizeStartWidthRef.current + deltaPercent));
    setMiddlePanelWidth(newWidth);
  };

  const handleMouseUp = () => {
    isResizingRef.current = false;
    document.removeEventListener('mousemove', handleMouseMove);
    document.removeEventListener('mouseup', handleMouseUp);
  };

  // 清理事件监听器
  useEffect(() => {
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  return (
    <div
      style={{
        display: "flex",
        height: "100vh",
        backgroundColor: "#FFFFFF",
        position: "relative",
        overflow: "hidden",
        paddingLeft:
          showCampaignSidebar && sidebarCollapsed ? 48 : 0,
      }}
    >
      {/* 收缩状态下的左侧窄栏（仿照 Manus 左栏） */}
      {showCampaignSidebar && sidebarCollapsed && (
      <div
        style={{
            position: "absolute",
            top: 0,
            left: 0,
            bottom: 0,
            width: 48,
            backgroundColor: "#F3F4F6",
          borderRight: "1px solid #E5E7EB",
          display: "flex",
            flexDirection: "column",
            alignItems: "center",
            paddingTop: 16,
            paddingBottom: 16,
            gap: 12,
            zIndex: 30,
          }}
        >
          {/* 视图切换 / 展开按钮 */}
          <button
            type="button"
            onClick={() => setSidebarCollapsed(false)}
            style={{
              width: 32,
              height: 32,
              borderRadius: 8,
              border: "none",
              backgroundColor: "transparent",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              padding: 0,
            }}
          >
            <div
              style={{
                width: 18,
                height: 16,
                borderRadius: 4,
                border: "1.5px solid #111827",
                display: "flex",
                flexDirection: "row",
                overflow: "hidden",
                boxSizing: "border-box",
              }}
            >
              <div
                style={{
                  width: "45%",
                  borderRight: "1.5px solid #111827",
                  backgroundColor: "transparent",
                }}
              />
              <div style={{ flex: 1 }} />
            </div>
          </button>

          {/* 新建 Campaign 按钮：圆形加号图标 */}
          <button
            type="button"
            onClick={() => handleQuickAction("publish")}
            style={{
              width: 32,
              height: 32,
              borderRadius: 8,
              border: "none",
              backgroundColor: "transparent",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              padding: 0,
            }}
          >
            <div
              style={{
                width: 18,
                height: 18,
                borderRadius: "50%",
                border: "1.5px solid #111827",
                position: "relative",
                boxSizing: "border-box",
              }}
            >
              <div
                style={{
                  position: "absolute",
                  top: "50%",
                  left: "50%",
                  width: 8,
                  height: 1.5,
                  backgroundColor: "#111827",
                  transform: "translate(-50%, -50%)",
                }}
              />
              <div
                style={{
                  position: "absolute",
                  top: "50%",
                  left: "50%",
                  width: 1.5,
                  height: 8,
                  backgroundColor: "#111827",
                  transform: "translate(-50%, -50%)",
                }}
              />
            </div>
          </button>
        </div>
      )}
      {/* 左侧菜单栏：已登录即可见 */}
      {showCampaignSidebar && (
      <div
        style={{
          width: sidebarCollapsed ? 0 : 240,
          backgroundColor: "#F9FAFB",
          borderRight: sidebarCollapsed ? "none" : "1px solid #E5E7EB",
          display: sidebarCollapsed ? "none" : "flex",
          flexDirection: "column",
          transition: "width 0.3s ease",
          flexShrink: 0
        }}
      >
        {/* Logo、视图切换与新建按钮 */}
        <div
          style={{
            padding: "16px",
            borderBottom: "1px solid #E5E7EB",
            display: "flex",
            alignItems: "center",
            justifyContent: sidebarCollapsed ? "center" : "space-between"
          }}
        >
          {!sidebarCollapsed && (
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div
                style={{
                  width: 24,
                  height: 24,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center"
                }}
              >
                <BinLogo size={24} />
              </div>
              <div style={{ fontWeight: 600, color: "#1F2937", fontSize: 14 }}>
                Maxin AI
              </div>
            </div>
          )}

          {sidebarCollapsed ? (
            <div
              style={{
                display: "flex",
                gap: 8,
                padding: 2,
                borderRadius: 999,
                backgroundColor: "#F3F4F6",
                border: "1px solid #E5E7EB",
              }}
            >
              {/* 视图切换 / 展开按钮：仿照左侧布局图标 */}
          <button
                type="button"
                onClick={() => setSidebarCollapsed(false)}
                style={{
                  width: 28,
                  height: 20,
                  borderRadius: 999,
                  border: "none",
                  backgroundColor: "#FFFFFF",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                <div
                  style={{
                    width: 16,
                    height: 12,
                    borderRadius: 4,
                    border: "1.5px solid #111827",
                    display: "flex",
                    flexDirection: "row",
                    overflow: "hidden",
                    boxSizing: "border-box",
                  }}
                >
                  <div
                    style={{
                      width: "45%",
                      borderRight: "1.5px solid #111827",
                      backgroundColor: "transparent",
                    }}
                  />
                  <div style={{ flex: 1 }} />
                </div>
              </button>

              {/* 新建 Campaign 按钮：圆形加号图标 */}
              <button
                type="button"
                onClick={() => handleQuickAction("publish")}
                style={{
                  width: 28,
                  height: 20,
                  borderRadius: 999,
                  border: "none",
                  backgroundColor: "#FFFFFF",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                <div
                  style={{
                    width: 14,
                    height: 14,
                    borderRadius: "50%",
                    border: "1.5px solid #111827",
                    position: "relative",
                    boxSizing: "border-box",
                  }}
                >
                  <div
                    style={{
                      position: "absolute",
                      top: "50%",
                      left: "50%",
                      width: 7,
                      height: 1.5,
                      backgroundColor: "#111827",
                      transform: "translate(-50%, -50%)",
                    }}
                  />
                  <div
                    style={{
                      position: "absolute",
                      top: "50%",
                      left: "50%",
                      width: 1.5,
                      height: 7,
                      backgroundColor: "#111827",
                      transform: "translate(-50%, -50%)",
                    }}
                  />
                </div>
              </button>
            </div>
          ) : (
            <button
              onClick={() => setSidebarCollapsed(true)}
            style={{
              background: "none",
              border: "none",
              cursor: "pointer",
                padding: 0,
                width: 32,
                height: 24,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <div
                style={{
                  width: 16,
                  height: 14,
                  borderRadius: 4,
                  border: "1.5px solid #111827",
                  display: "flex",
                  flexDirection: "row",
                  overflow: "hidden",
                  boxSizing: "border-box",
                }}
              >
                <div
                  style={{
                    width: "45%",
                    borderRight: "1.5px solid #111827",
                    backgroundColor: "transparent",
                  }}
                />
                <div style={{ flex: 1 }} />
              </div>
          </button>
          )}
        </div>

        {/* 发布新的 Campaign（仅按钮，无额外说明文字） */}
        {!sidebarCollapsed && (
          <div style={{ padding: "12px", borderBottom: "1px solid #E5E7EB" }}>
            <button
              onClick={() => handleQuickAction("publish")}
              style={{
                width: "100%",
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid #E5E7EB",
                background: "#FFFFFF",
                color: "#1F2937",
                fontSize: 14,
                fontWeight: 500,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: 8,
                justifyContent: "flex-start",
                transition: "all 0.2s",
              }}
              onMouseEnter={(e) => {
                e.target.style.backgroundColor = "#F3F4F6";
                e.target.style.borderColor = "#111827";
              }}
              onMouseLeave={(e) => {
                e.target.style.backgroundColor = "#FFFFFF";
                e.target.style.borderColor = "#E5E7EB";
              }}
            >
              <div
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: "50%",
                  border: "1.5px solid #111827",
                  position: "relative",
                  boxSizing: "border-box",
                }}
              >
                <div
                  style={{
                    position: "absolute",
                    top: "50%",
                    left: "50%",
                    width: 8,
                    height: 1.5,
                    backgroundColor: "#111827",
                    transform: "translate(-50%, -50%)",
                  }}
                />
                <div
                  style={{
                    position: "absolute",
                    top: "50%",
                    left: "50%",
                    width: 1.5,
                    height: 8,
                    backgroundColor: "#111827",
                    transform: "translate(-50%, -50%)",
                  }}
                />
              </div>
              <span>发布 Campaign</span>
            </button>
          </div>
        )}

        {/* Campaign 草稿 + 已发布 Campaign */}
        <div style={{ flex: 1, padding: "12px", overflowY: "auto" }}>
          {sidebarCollapsed ? null : (
            <>
              {/* 只有在存在草稿 / 已发布会话，或加载/拉取出错时，才展示下方列表，避免在完全空状态点击发布按钮时闪烁文字 */}
              {(sessionsError ||
                draftCampaignSessions.length > 0 ||
                publishedSessions.length > 0) && (
                <>
                  {/* Campaign 草稿列表（仅在有草稿时展示） */}
                  <div>
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        color: "#9CA3AF",
                        marginBottom: 8,
                        textTransform: "uppercase",
                      }}
                    >
              Campaign 草稿
            </div>
          {loadingSessions ? (
                      <div
                        style={{
                          padding: "12px",
              fontSize: 12,
              color: "#9CA3AF",
                        }}
                      >
                        加载中...
            </div>
          ) : sessionsError ? (
                      <div
                        style={{
                          padding: "12px",
              fontSize: 11,
              color: "#EF4444",
                          lineHeight: 1.4,
                        }}
                      >
                  <div style={{ marginBottom: 4, fontWeight: 600 }}>加载失败</div>
                  <div style={{ fontSize: 10, color: "#9CA3AF" }}>{sessionsError}</div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      loadCampaignSessions();
                    }}
                    style={{
                      marginTop: 8,
                      padding: "4px 8px",
                      fontSize: 10,
                      backgroundColor: "#3B82F6",
                      color: "#FFFFFF",
                      border: "none",
                      borderRadius: 4,
                            cursor: "pointer",
                    }}
                  >
                    重试
                  </button>
            </div>
          ) : draftCampaignSessions.length === 0 ? (
                      <div
                        style={{
                          padding: "4px 0 8px",
              fontSize: 12,
              color: "#9CA3AF",
                        }}
                      >
                        暂无草稿
            </div>
          ) : (
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 4,
                          marginBottom: 4,
                        }}
                      >
              {draftCampaignSessions.map((session) => {
                const isActive = session.id === currentSessionId;
                return (
                  <div
                    key={session.id}
                    onClick={() => {
                      if (renamingSessionId === session.id) return;
                      handleSwitchSession(session.id);
                    }}
                    style={{
                                padding: "10px 12px",
                      borderRadius: 8,
                      backgroundColor: isActive ? "#E0F2FE" : "#FFFFFF",
                      border: `1px solid ${
                        renamingSessionId === session.id
                          ? "#2563EB"
                          : isActive
                            ? "#3B82F6"
                            : "#E5E7EB"
                      }`,
                      cursor: renamingSessionId === session.id ? "default" : "pointer",
                      fontSize: 12,
                      color: "#1F2937",
                      display: "flex",
                      alignItems: "center",
                                justifyContent: "space-between",
                      gap: 8,
                      position: "relative",
                                transition: "all 0.2s",
                    }}
                    onMouseEnter={(e) => {
                      setSessionRowHoverId(session.id);
                      if (!isActive && renamingSessionId !== session.id) {
                        e.currentTarget.style.backgroundColor = "#F3F4F6";
                        e.currentTarget.style.borderColor = "#D1D5DB";
                      }
                    }}
                    onMouseLeave={(e) => {
                      setSessionRowHoverId((cur) => (cur === session.id ? null : cur));
                      if (!isActive && renamingSessionId !== session.id) {
                        e.currentTarget.style.backgroundColor = "#FFFFFF";
                        e.currentTarget.style.borderColor = "#E5E7EB";
                      }
                    }}
                  >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          {renamingSessionId === session.id ? (
                            <input
                              ref={renameInputRef}
                              value={renameInputValue}
                              onChange={(e) => {
                                const v = e.target.value;
                                setRenameInputValue(v);
                                renameValueRef.current = v;
                              }}
                              onClick={(e) => e.stopPropagation()}
                              onMouseDown={(e) => e.stopPropagation()}
                              onKeyDown={(e) => onRenameInputKeyDown(e, session.id)}
                              onBlur={() => onRenameInputBlur(session.id)}
                              maxLength={200}
                              style={{
                                width: "100%",
                                fontSize: 12,
                                fontWeight: isActive ? 600 : 500,
                                marginBottom: 2,
                                padding: "4px 8px",
                                borderRadius: 6,
                                border: "1px solid #2563EB",
                                outline: "none",
                                boxSizing: "border-box",
                                color: "#111827",
                                background: "#FFFFFF",
                              }}
                            />
                          ) : (
                                <div
                                  style={{
                            fontWeight: isActive ? 600 : 500,
                            marginBottom: 2,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                            {session.title || "未命名草稿"}
                          </div>
                          )}
                                <div
                                  style={{
                            fontSize: 10,
                            color: "#9CA3AF",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                            {session.updatedAt 
                                    ? new Date(session.updatedAt).toLocaleString("zh-CN", {
                                        timeZone: BEIJING_TIME_ZONE,
                                        month: "short",
                                        day: "numeric",
                                        hour: "2-digit",
                                        minute: "2-digit",
                                      })
                                    : ""}
                          </div>
                        </div>
                        <UnreadCountBadge
                          count={sessionUnreadTotal(session.id)}
                          title="未读：Bin 消息 + 红人新沟通记录"
                        />
                        {renamingSessionId !== session.id ? (
                          <CampaignSessionRowMenu
                            sessionId={session.id}
                            showTrigger={
                              sessionRowHoverId === session.id || sessionRowMenuId === session.id
                            }
                            menuOpen={sessionRowMenuId === session.id}
                            onToggleMenu={() =>
                              setSessionRowMenuId((open) =>
                                open === session.id ? null : session.id
                              )
                            }
                            onRename={() =>
                              beginRenameSession(session.id, session.title || "未命名草稿")
                            }
                            onDelete={() => handleDeleteSession(session.id)}
                          />
                        ) : null}
                  </div>
                );
              })}
            </div>
          )}
                  </div>

                  {/* 已发布 Campaign 区块：仅在有已发布时展示标题和列表 */}
            <div style={{ marginTop: 16 }}>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: "#9CA3AF",
                  marginBottom: 8,
                        textTransform: "uppercase",
                }}
              >
                已发布 Campaign
              </div>
              {loadingSessions ? (
                <div
                  style={{
                    padding: "8px 0",
                    fontSize: 12,
                          color: "#9CA3AF",
                  }}
                >
                  加载中...
                </div>
              ) : publishedSessions.length === 0 ? (
                <div
                  style={{
                    padding: "4px 0",
                    fontSize: 12,
                          color: "#9CA3AF",
                  }}
                >
                  暂无已发布的 Campaign
                </div>
              ) : (
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 12,
                        }}
                      >
                  {[
                    { key: "running", label: "进行中", items: publishedSessionGroups.running },
                    { key: "paused", label: "已暂停", items: publishedSessionGroups.paused },
                    { key: "completed", label: "已完成", items: publishedSessionGroups.completed },
                  ].map((group) =>
                    group.items.length === 0 ? null : (
                      <div key={group.key}>
                        <div
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            color: "#6B7280",
                            marginBottom: 6,
                          }}
                        >
                          {group.label}
                        </div>
                        <div
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                  {group.items.map((session) => {
                    const isActive = session.id === currentSessionId;
                    return (
                      <div
                        key={session.id}
                        data-session-id={session.id}
                        data-campaign-id={session.campaignId || ""}
                        onClick={() => {
                          if (renamingSessionId === session.id) return;
                          handleSwitchSession(session.id);
                        }}
                        style={{
                          padding: "8px 10px",
                          borderRadius: 8,
                          backgroundColor: isActive ? "#EEF2FF" : "#FFFFFF",
                          border: `1px solid ${
                            renamingSessionId === session.id
                              ? "#2563EB"
                              : isActive
                                ? "#4F46E5"
                                : "#E5E7EB"
                          }`,
                          cursor: renamingSessionId === session.id ? "default" : "pointer",
                          fontSize: 12,
                          color: "#1F2937",
                          display: "flex",
                          flexDirection: "column",
                          gap: 2,
                                transition: "all 0.2s",
                        }}
                        onMouseEnter={(e) => {
                          setSessionRowHoverId(session.id);
                          if (!isActive && renamingSessionId !== session.id) {
                            e.currentTarget.style.backgroundColor = "#F3F4F6";
                            e.currentTarget.style.borderColor = "#D1D5DB";
                          }
                        }}
                        onMouseLeave={(e) => {
                          setSessionRowHoverId((cur) => (cur === session.id ? null : cur));
                          if (!isActive && renamingSessionId !== session.id) {
                            e.currentTarget.style.backgroundColor = "#FFFFFF";
                            e.currentTarget.style.borderColor = "#E5E7EB";
                          }
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          {renamingSessionId === session.id ? (
                            <input
                              ref={renameInputRef}
                              value={renameInputValue}
                              onChange={(e) => {
                                const v = e.target.value;
                                setRenameInputValue(v);
                                renameValueRef.current = v;
                              }}
                              onClick={(e) => e.stopPropagation()}
                              onMouseDown={(e) => e.stopPropagation()}
                              onKeyDown={(e) => onRenameInputKeyDown(e, session.id)}
                              onBlur={() => onRenameInputBlur(session.id)}
                              maxLength={200}
                              style={{
                                flex: 1,
                                minWidth: 0,
                                fontSize: 12,
                                fontWeight: isActive ? 600 : 500,
                                padding: "4px 8px",
                                borderRadius: 6,
                                border: "1px solid #2563EB",
                                outline: "none",
                                boxSizing: "border-box",
                                color: "#111827",
                                background: "#FFFFFF",
                              }}
                            />
                          ) : (
                          <div
                            style={{
                              fontWeight: isActive ? 600 : 500,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              flex: 1,
                              minWidth: 0,
                            }}
                          >
                            {session.title || "已发布 Campaign"}
                          </div>
                          )}
                          <UnreadCountBadge
                            count={sessionUnreadTotal(session.id)}
                            title="未读：Bin 消息 + 红人新沟通记录"
                          />
                          {renamingSessionId !== session.id ? (
                            <CampaignSessionRowMenu
                              sessionId={session.id}
                              showTrigger={
                                sessionRowHoverId === session.id || sessionRowMenuId === session.id
                              }
                              menuOpen={sessionRowMenuId === session.id}
                              onToggleMenu={() =>
                                setSessionRowMenuId((open) =>
                                  open === session.id ? null : session.id
                                )
                              }
                              onRename={() =>
                                beginRenameSession(session.id, session.title || "已发布 Campaign")
                              }
                              onDelete={() => handleDeletePublishedSession(session.id)}
                            />
                          ) : null}
                        </div>
                        {session.updatedAt && (
                          <div
                            style={{
                              fontSize: 10,
                              color: "#9CA3AF",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {new Date(session.updatedAt).toLocaleString("zh-CN", {
                              timeZone: BEIJING_TIME_ZONE,
                              month: "short",
                              day: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                        </div>
                      </div>
                    )
                  )}
                </div>
              )}
            </div>
                </>
              )}
            </>
          )}
        </div>
        {authUser && (
          <div
            style={{
              borderTop: "1px solid #E5E7EB",
              padding: "10px 12px",
              flexShrink: 0,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <SidebarAccountMenu
              user={authUser}
              menuOpen={accountMenuOpen}
              onToggleMenu={() => setAccountMenuOpen((open) => !open)}
              showBillingMenu={!!(authUser?.isCompanyAdmin || authUser?.isAdmin)}
              onBilling={() => {
                setAccountMenuOpen(false);
                setBillingPanelOpen(true);
              }}
              onRecharge={() => {
                setAccountMenuOpen(false);
                setRechargeModalOpen(true);
              }}
              showAboutMenu={!!authUser?.isAdmin}
              onAbout={() => {
                setAccountMenuOpen(false);
                setAboutModalOpen(true);
              }}
              onLogout={() => {
                setAccountMenuOpen(false);
                void handleLogout();
              }}
              onCreateAccount={() => {
                setAccountMenuOpen(false);
                setAdminAccountPanelTab("create");
                setAdminAccountPanelOpen(true);
              }}
              onTopUp={() => {
                setAccountMenuOpen(false);
                setAdminAccountPanelTab("topup");
                setAdminAccountPanelOpen(true);
              }}
              switchPanelOpen={switchPanelOpen}
              onToggleSwitchPanel={() => setSwitchPanelOpen((open) => !open)}
              switchQuery={switchQuery}
              onSwitchQueryChange={setSwitchQuery}
              switchUsers={switchUsers}
              switchLoading={switchLoading}
              onSwitchToUser={(id) => void handleSwitchToUser(id)}
              onSwitchReset={() => void handleSwitchReset()}
              isActingAs={!!authUser.isActingAs}
              realUser={authUser.realUser}
            />
            {authUser.isAdmin ? (
              <a
                href="/ops"
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  fontSize: 11,
                  color: "#3B82F6",
                  textAlign: "center",
                  textDecoration: "none",
                }}
              >
                虚拟机运维台
              </a>
            ) : null}
          </div>
        )}
      </div>
      )}

      {/* 中间和右侧面板容器 */}
      <div
        style={{
          flex: 1,
          display: "flex",
          overflow: "hidden",
          position: "relative",
          paddingTop: 0,
          boxSizing: "border-box",
        }}
      >
        {/* 右侧主区域：空状态时占满右侧（学习 Manus），有对话时再拆分中间/右侧 */}
        <div
          style={{
            width: isEmptyState
              ? "100%"
              : showBinComputerPanel
                ? `${middlePanelWidth}%`
                : "100%",
            display: "flex",
            flexDirection: "column",
            borderRight: showBinComputerPanel ? "1px solid #E5E7EB" : "none",
            backgroundColor: "#FFFFFF",
            transition: "width 0.2s ease"
          }}
        >
          <main
            style={{
              flex: 1,
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
              backgroundColor: "#FFFFFF"
            }}
          >
        {isEmptyState ? (
          // 空状态：欢迎界面（学习 DeepSeek / Manus，右侧区域正中央）
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              width: "100%",
              height: "100%",
              padding: "24px 40px",
              boxSizing: "border-box"
            }}
          >
            <div
              style={{
                fontSize: 32,
                fontWeight: 700,
                color: "#1F2937",
                marginBottom: 12,
                fontFamily: "system-ui, -apple-system, sans-serif"
              }}
            >
              Maxin AI
            </div>
            
            <div
              style={{
                fontSize: 18,
                color: "#6B7280",
                marginBottom: 48,
                textAlign: "center"
              }}
            >
              我是 Bin，你的红人营销助手
            </div>

            {/* 大输入框 */}
            <form
              onSubmit={handleSend}
              style={{
                width: "100%",
                maxWidth: 600,
                marginBottom: 24
              }}
            >
              <div
                style={{
                  position: "relative",
                  display: "flex",
                  alignItems: "center",
                  backgroundColor: "#FFFFFF",
                  borderRadius: 16,
                  border: inputFocused ? "2px solid #111827" : "2px solid #E5E7EB",
                  padding: "12px 16px",
                  transition: "all 0.2s",
                  boxShadow: inputFocused 
                    ? "0 4px 12px rgba(15, 23, 42, 0.18)" 
                    : "0 2px 8px rgba(0,0,0,0.04)"
                }}
              >
                <div
                  style={{
                    width: 24,
                    height: 24,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    marginRight: 12,
                    flexShrink: 0
                  }}
                >
                  <BinLogo size={22} />
                </div>
                <textarea
                  ref={inputTextAreaRefMain}
                  className="bin-chat-textarea"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onFocus={() => setInputFocused(true)}
                  onBlur={() => setInputFocused(false)}
                  rows={1}
                  placeholder="发送消息给Bin"
                  style={{
                    flex: 1,
                    resize: "none",
                    border: "none",
                    outline: "none",
                    fontSize: 15,
                    backgroundColor: "transparent",
                    color: "#1F2937",
                    fontFamily: "system-ui, -apple-system, sans-serif",
                    lineHeight: 1.5,
                    minHeight: 24,
                    maxHeight: 220,
                    overflowY: "auto"
                  }}
                  onKeyDown={(e) => {
                    const isComposing =
                      e.nativeEvent?.isComposing || e.isComposing || e.keyCode === 229;
                    if (isComposing) return;
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      handleSend(e);
                    }
                  }}
                />
                <button
                  type="submit"
                  disabled={loading || !input.trim()}
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: "50%",
                    border: "none",
              background: loading || !input.trim()
                      ? "#E5E7EB"
                      : "#60A5FA",
              color: loading || !input.trim() ? "#9CA3AF" : "#FFFFFF",
                    cursor: loading || !input.trim() ? "not-allowed" : "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    transition: "all 0.2s",
                    flexShrink: 0,
                    marginLeft: 8
                  }}
                  onMouseEnter={(e) => {
                    if (!loading && input.trim()) {
                      e.target.style.transform = "translateY(-1px)";
                      e.target.style.boxShadow = "0 2px 8px rgba(59, 130, 246, 0.4)";
                    }
                  }}
                  onMouseLeave={(e) => {
                    if (!loading && input.trim()) {
                      e.target.style.transform = "translateY(0)";
                      e.target.style.boxShadow = "none";
                    }
                  }}
                >
                  <ChatSendUpIcon />
                </button>
              </div>
            </form>
          </div>
        ) : (
          // 有对话时：显示聊天界面（发布阶段无右栏时居中收窄，参考常见 Chat 布局）
          <div
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              padding: "20px",
              boxSizing: "border-box",
              overflow: "hidden"
            }}
          >
            <div
              style={{
                width: "100%",
                maxWidth: showBinComputerPanel ? "none" : 820,
                marginLeft: showBinComputerPanel ? 0 : "auto",
                marginRight: showBinComputerPanel ? 0 : "auto",
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: "column",
              overflow: "hidden"
            }}
          >
            <div
              ref={chatContainerRef}
              style={{
                flex: 1,
                overflowY: "auto",
                paddingRight: 8
              }}
              onScroll={(e) => {
                // 检测用户是否手动滚动
                const container = e.target;
                const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 200;
                // 如果用户不在底部附近，禁用自动滚动（用户可能在查看历史消息）
                if (!isNearBottom) {
                  shouldAutoScrollRef.current = false;
                } else {
                  // 如果用户滚动回底部，重新启用自动滚动
                  shouldAutoScrollRef.current = true;
                  // 未读提示：滚到底部即标记该会话已读
                  const assistantCount = Array.isArray(messages)
                    ? messages.filter((m) => m?.role === "assistant").length
                    : 0;
                  void markSessionRead(currentSessionId, `a${assistantCount}`);
                }
              }}
            >
              {chatRenderableItems.map((item) => {
                if (item.type === "separator") {
                  return <ChatTimeSeparator key={item.key} label={item.label} />;
                }
                const m = item.message;
                if (!isChatVisibleMessage(m)) return null;
                const visibleContent = String(m.content || "").trim();
                const attachmentOnly =
                  m.role === "user" && isAttachmentOnlyUserMessage(m);
                const showTextBubble = visibleContent && !attachmentOnly;
                const messageAttachments = Array.isArray(m.attachments)
                  ? m.attachments
                  : [];
                return (
                <div
                  key={item.key}
                  style={{
                    display: "flex",
                    justifyContent:
                      m.role === "user" ? "flex-end" : "flex-start",
                    marginBottom: 16,
                    animation: "fadeIn 0.3s ease-in"
                  }}
                >
                  <div
                    style={{
                      maxWidth: "80%",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      alignItems: m.role === "assistant" ? "flex-start" : "flex-end"
                    }}
                  >
                    {m.role === "assistant" && (
                      <div style={{ marginLeft: 2 }}>
                        <BinLogo size={22} />
                      </div>
                    )}
                    {messageAttachments.length > 0 && m.role === "user" && (
                      <div className="bin-chat-message-attachments">
                        {messageAttachments.map((att, attIdx) => (
                          <ChatAttachmentCard
                            key={`${item.key}-att-${attIdx}`}
                            attachment={att}
                            variant="message"
                            downloadHref={chatAttachmentDownloadHref(currentSessionId, att)}
                          />
                        ))}
                      </div>
                    )}
                    {(showTextBubble ||
                      (messageAttachments.length > 0 && m.role === "assistant")) && (
                      <div
                        style={{
                          padding: "12px 16px",
                          borderRadius: 12,
                          backgroundColor:
                            m.role === "user"
                              ? "#F3F4F6"
                              : "#FFFFFF",
                          color: m.role === "user" ? "#111827" : "#1F2937",
                          fontSize: 14,
                          whiteSpace: "pre-wrap",
                          lineHeight: 1.6,
                          border: "1px solid #E5E7EB",
                          boxShadow: "none",
                          wordBreak: "break-word",
                          overflowWrap: "break-word"
                        }}
                      >
                        {messageAttachments.length > 0 &&
                          m.role === "assistant" &&
                          messageAttachments.map((att, attIdx) => (
                            <ChatAttachmentCard
                              key={`${item.key}-att-${attIdx}`}
                              attachment={att}
                              variant="message"
                              downloadHref={chatAttachmentDownloadHref(currentSessionId, att)}
                            />
                          ))}
                        {showTextBubble && renderMessageContent(m.content)}
                      </div>
                    )}
                    {/* 思考过程展示 - 精简版（类似 Manus / Cursor） */}
                    {m.role === "assistant" && m.thinking && m.thinking.steps && m.thinking.steps.length > 0 && !visibleContent && (
                      <div
                        style={{
                          marginTop: 8,
                          padding: "8px 12px",
                          borderRadius: 999,
                          backgroundColor: "#F3F4F6",
                          fontSize: 12,
                          color: "#6B7280",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          maxWidth: "100%"
                        }}
                      >
                        <span
                          className="thinking-dot"
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: "50%",
                            backgroundColor: "#60A5FA",
                            display: "inline-block"
                          }}
                        />
                        <span style={{ whiteSpace: "nowrap" }}>Bin 正在思考</span>
                        <span style={{ whiteSpace: "nowrap" }}>·</span>
                        <span style={{ whiteSpace: "nowrap" }}>
                          {translateToBusinessLanguage(
                            m.thinking.steps[m.thinking.steps.length - 1].agent,
                            m.thinking.steps[m.thinking.steps.length - 1].action,
                            m.thinking.steps[m.thinking.steps.length - 1].result
                          ).title}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
                );
              })}
              {!loading && context?.workflowState === "campaign_preview" && context.previewToken && (
                <div style={{display:"flex",gap:10,margin:"12px 0 20px"}}>
                  <button type="button" disabled={!!input.trim() || !!pendingChatAttachments.length}
                    onClick={() => runChatSend("确认发布")}
                    style={{border:0,borderRadius:10,padding:"10px 20px",background:"#171717",color:"white",cursor:"pointer"}}>
                    确认发布
                  </button>
                  <button type="button" onClick={() => {
                    inputTextAreaRefFooter.current?.focus();
                    if (!input) setInput("请修改：");
                  }} style={{border:"1px solid #ddd",borderRadius:10,padding:"10px 20px",background:"white",cursor:"pointer"}}>
                    修改信息
                  </button>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>
            
            {/* 输入框 */}
            <form
              onSubmit={handleSend}
              style={{
                paddingTop: "16px",
                borderTop: "1px solid #E5E7EB",
                flexShrink: 0
              }}
            >
              <div style={{ display: "flex", gap: 8, alignItems: "stretch" }}>
                <div
                  className="bin-chat-composer"
                  onDragOver={handleChatComposerDragOver}
                  onDrop={handleChatComposerDrop}
                >
                  {pendingChatAttachments.length > 0 && (
                    <div className="bin-chat-composer__attachments">
                      {pendingChatAttachments.map((att, idx) => (
                        <ChatAttachmentCard
                          key={`${att.storageKey}-${idx}`}
                          attachment={att}
                          variant="composer"
                          downloadHref={chatAttachmentDownloadHref(
                            currentSessionId,
                            att
                          )}
                          onRemove={() =>
                            setPendingChatAttachments((prev) =>
                              prev.filter((_, i) => i !== idx)
                            )
                          }
                        />
                      ))}
                    </div>
                  )}
                  <textarea
                    ref={inputTextAreaRefFooter}
                    className="bin-chat-composer__textarea bin-chat-textarea"
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    rows={1}
                    placeholder="发送消息给Bin"
                    onKeyDown={(e) => {
                      const isComposing =
                        e.nativeEvent?.isComposing || e.isComposing || e.keyCode === 229;
                      if (isComposing) return;
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        handleSend(e);
                      }
                    }}
                  />
                  <div className="bin-chat-composer__toolbar">
                    <div className="bin-chat-composer__actions">
                      {isExecutionPhaseGlobal && currentSessionId && (
                        <>
                          <input
                            ref={importListFileInputRef}
                            type="file"
                            multiple
                            accept={CHAT_UPLOAD_ACCEPT}
                            style={{ display: "none" }}
                            onChange={handleInfluencerListFileChange}
                          />
                          <button
                            type="button"
                            className="bin-chat-composer__icon-btn"
                            disabled={importListUploading || loading}
                            onClick={() => importListFileInputRef.current?.click()}
                            title={`上传附件（${CHAT_UPLOAD_FRIENDLY_LABEL}，最多 ${MAX_CHAT_ATTACHMENTS} 个；单文件≤25MB、单封合计≤25MB）`}
                            aria-label="上传附件"
                          >
                            {importListUploading ? (
                              <span style={{ fontSize: 14, lineHeight: 1 }}>…</span>
                            ) : (
                              <ChatPaperclipIcon size={20} />
                            )}
                          </button>
                        </>
                      )}
                      <button
                        type="submit"
                        className={`bin-chat-composer__send-btn ${
                          loading || (!input.trim() && pendingChatAttachments.length === 0)
                            ? "bin-chat-composer__send-btn--disabled"
                            : "bin-chat-composer__send-btn--enabled"
                        }`}
                        disabled={
                          loading || (!input.trim() && pendingChatAttachments.length === 0)
                        }
                      >
                        <ChatSendUpIcon />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </form>
            </div>
          </div>
        )}
          </main>
        </div>

        {/* 拖拽调整宽度的分隔条（仅已发布且展示 Bin 的电脑时） */}
        {showBinComputerPanel && (
          <div
            onMouseDown={handleMouseDown}
            style={{
              width: "4px",
              backgroundColor: "#E5E7EB",
              cursor: "col-resize",
              flexShrink: 0,
              transition: "background-color 0.2s",
              zIndex: 10
            }}
            onMouseEnter={(e) => {
              e.target.style.backgroundColor = "#0F172A";
            }}
            onMouseLeave={(e) => {
              if (!isResizingRef.current) {
                e.target.style.backgroundColor = "#E5E7EB";
              }
            }}
          />
        )}

        {/* 右侧：Agent 工作界面（仅已发布 campaign 展示） */}
        {showBinComputerPanel && (
          <div
            style={{
              width: `${100 - middlePanelWidth}%`,
              display: "flex",
              flexDirection: "column",
              backgroundColor: "#F9FAFB",
              borderLeft: "1px solid #E5E7EB",
              overflow: "hidden",
              transition: "width 0.2s ease"
            }}
          >
            {/* 右侧面板标题栏 - 可折叠 */}
            <div style={{
              padding: "12px 16px",
              borderBottom: "1px solid #E5E7EB",
              backgroundColor: "#FFFFFF",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between"
            }}>
              <div style={{
                fontSize: 14,
                fontWeight: 600,
                color: "#1F2937",
                display: "flex",
                alignItems: "center",
                gap: 8
              }}>
                💻 Bin的电脑
              </div>
              {isExecutionPhaseGlobal && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    backgroundColor: "#F3F4F6",
                    borderRadius: 8,
                    padding: 2
                  }}
                >
                  {[
                    { key: "overview", label: "执行总览" },
                    { key: "notes", label: "工作笔记" },
                    { key: "live", label: "工作实况" },
                  ].map((tab) => {
                    const active = binComputerView === tab.key;
                    const isLive = tab.key === "live";
                    return (
                      <button
                        key={tab.key}
                        onClick={() => handleBinComputerViewChange(tab.key, true)}
                        style={{
                          border: "none",
                          backgroundColor: active ? "#FFFFFF" : "transparent",
                          color: active ? "#111827" : "#6B7280",
                          fontSize: 12,
                          fontWeight: active ? 600 : 500,
                          padding: "6px 10px",
                          borderRadius: 6,
                          cursor: "pointer",
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none"
                        }}
                      >
                        {tab.label}
                        {isLive && workLiveUnreadCount > 0 && !active && (
                          <span
                            style={{
                              minWidth: 16,
                              height: 16,
                              padding: "0 4px",
                              borderRadius: 999,
                              backgroundColor: "#EF4444",
                              color: "#FFFFFF",
                              fontSize: 10,
                              lineHeight: "16px",
                              textAlign: "center",
                              fontWeight: 600
                            }}
                          >
                            {workLiveUnreadCount > 99 ? "99+" : workLiveUnreadCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div style={{
              flex: 1,
              overflow: "hidden",
              padding: "16px",
              display: "flex",
            flexDirection: "column"
            }}>
              {/* 显示右侧 Agent 工作区域：根据 workflowState 在「发布阶段」和「执行阶段」之间切换布局 */}
              {(() => {
                const isExecutionPhase = isExecutionPhaseGlobal;

                // 执行总览数据来自 report-config / work-notes / execution-status，不依赖 lastMessage.thinking
                if (isExecutionPhase && binComputerView === "overview") {
                  const cols = executionStatus?.columns || {};
                  const needSampleFlag = executionStatus?.needSample !== false;
                  const executionUsernameSet = new Set();
                  if (executionStatus?.columns) {
                    for (const colKey of [
                      "contacted",
                      "pendingPrice",
                      "pendingShippingAddress",
                      "pendingSample",
                      "pendingDraft",
                      "pendingDraftScript",
                      "pendingDraftVideo",
                      "published",
                    ]) {
                      for (const row of executionStatus.columns[colKey] || []) {
                        if (row?.id) executionUsernameSet.add(row.id);
                      }
                    }
                  }
                  const stageDefsAll = [
                    {
                      key: "analyzed",
                      title: EXECUTION_STAGE_TITLES.analyzed,
                      items: analyzedCandidatesItems,
                    },
                    {
                      key: "contacted",
                      title: EXECUTION_STAGE_TITLES.contacted,
                      items: cols.contacted || [],
                    },
                    {
                      key: "pendingPrice",
                      title: EXECUTION_STAGE_TITLES.pendingPrice,
                      items: cols.pendingPrice || [],
                    },
                    {
                      key: "pendingSample",
                      title: EXECUTION_STAGE_TITLES.pendingSample,
                      items: [
                        ...(cols.pendingShippingAddress || []),
                        ...(cols.pendingSample || []),
                      ],
                    },
                    {
                      key: "pendingDraft",
                      title: EXECUTION_STAGE_TITLES.pendingDraft,
                      items: cols.pendingDraft || [],
                    },
                    {
                      key: "published",
                      title: EXECUTION_STAGE_TITLES.published,
                      items: cols.published || [],
                    },
                  ];
                  const stageDefs = stageDefsAll.filter(
                    (s) => s.key !== "pendingSample" || needSampleFlag
                  );
                  const currentStage =
                    stageDefs.find((s) => s.key === activeExecutionStage) ||
                    stageDefs.find((s) => s.key === "contacted") ||
                    stageDefs[0];
                  const currentItems = currentStage.items;
                  const { recommendedItems, notRecommendedItems } =
                    currentStage.key === "analyzed"
                      ? partitionAnalyzedCandidates(currentItems)
                      : { recommendedItems: [], notRecommendedItems: [] };
                  const { pendingReviewItems, overBudgetItems, countryItems, rejectedItems } =
                    currentStage.key === "pendingPrice"
                      ? partitionPendingPriceItems(currentItems)
                      : { pendingReviewItems: [], overBudgetItems: [], countryItems: [], rejectedItems: [] };
                  const pendingShippingAddressItems =
                    currentStage.key === "pendingSample"
                      ? cols.pendingShippingAddress || []
                      : [];
                  const pendingSampleReadyItems =
                    currentStage.key === "pendingSample"
                      ? cols.pendingSample || []
                      : [];
                  const pendingDraftScriptItems = cols.pendingDraftScript || [];
                  const pendingDraftVideoItems = cols.pendingDraftVideo || [];
                  const sortPendingDraftItems = (items, reviewStages) => {
                    const arr = [...items];
                    arr.sort((a, b) => {
                      const ar = reviewStages.has(a?.stage) ? 0 : 1;
                      const br = reviewStages.has(b?.stage) ? 0 : 1;
                      return ar - br;
                    });
                    return arr;
                  };
                  const activeExecutionItems =
                    currentStage.key === "pendingPrice"
                      ? activePendingPriceSubTab === "pending"
                        ? pendingReviewItems
                        : activePendingPriceSubTab === "country" ? countryItems.filter(item => item.countryReview === countryTab)
                        : activePendingPriceSubTab === "overBudget" ? overBudgetItems : rejectedItems
                      : currentStage.key === "pendingSample"
                        ? activePendingSampleSubTab === "confirmInfo"
                          ? pendingShippingAddressItems
                          : pendingSampleReadyItems
                      : currentStage.key === "pendingDraft"
                        ? activePendingDraftSubTab === "video"
                          ? sortPendingDraftItems(pendingDraftVideoItems, new Set(["video_review"]))
                          : sortPendingDraftItems(pendingDraftScriptItems, new Set(["script_review"]))
                      : currentItems;
                  const currentStageTotal =
                    currentStage.key === "analyzed"
                      ? analyzedCandidatesTotal ?? currentItems.length
                      : executionStatus?.totalByStage?.[currentStage.key] ?? currentItems.length;
                  const visibleExecutionItems = activeExecutionItems;
                  const countryCounts = executionStatus?.page?.nextCursorByStage?.pendingPrice ? executionStatus.countryCounts : null;
                  const missingCount = countryCounts?.missing ?? countryItems.filter(i => i.countryReview === "missing").length;
                  const mismatchCount = countryCounts?.mismatch ?? countryItems.filter(i => i.countryReview === "mismatch").length;
                  const pendingPricePendingTotal =
                    Math.max(0, (executionStatus?.totalByStage?.pendingPricePending ?? currentItems.filter(i => i.stage === "quote_submitted" && !i.budgetReview?.overBudget).length)
                      - (countryCounts?.pending ?? countryItems.filter(i => i.stage === "quote_submitted" && !i.budgetReview?.overBudget).length));
                  const pendingPriceRejectedTotal =
                    executionStatus?.totalByStage?.pendingPriceRejected ?? rejectedItems.length;
                  const pendingPriceSubTabs = [
                    { key: "pending", label: "待审核", count: pendingPricePendingTotal },
                    { key: "country", label: "国家不符合", count: missingCount + mismatchCount },
                    { key: "overBudget", label: "超预算", count: Math.max(0, (executionStatus?.totalByStage?.pendingPriceOverBudget ?? currentItems.filter(i => i.budgetReview?.overBudget).length) - (countryCounts?.overBudget ?? countryItems.filter(i => i.stage === "quote_submitted" && i.budgetReview?.overBudget).length)) },
                    ...(pendingPriceRejectedTotal > 0
                      ? [{ key: "rejected", label: "已拒绝", count: pendingPriceRejectedTotal }]
                      : []),
                  ];
                  const pendingSampleSubTabs = [
                    {
                      key: "confirmInfo",
                      label: "待确认寄样信息",
                      count:
                        executionStatus?.totalByStage?.pendingShippingAddress ??
                        pendingShippingAddressItems.length,
                    },
                    {
                      key: "ready",
                      label: "待寄送样品",
                      count:
                        executionStatus?.totalByStage?.pendingSampleReady ??
                        pendingSampleReadyItems.length,
                      badge: unreadStageBadge("pendingSample"),
                    },
                  ];
                  const analyzedSubTabs = [
                    {
                      key: "recommended",
                      label: "推荐",
                      count:
                        analyzedDbRecommendedCount != null
                          ? analyzedDbRecommendedCount
                          : "…",
                    },
                    {
                      key: "notRecommended",
                      label: "不推荐",
                      count:
                        analyzedDbNotRecommendedCount != null
                          ? analyzedDbNotRecommendedCount
                          : "…",
                    },
                    ...(analyzedExcludedTotal != null && analyzedExcludedTotal > 0
                      ? [
                          {
                            key: "excluded",
                            label: "禁止联系",
                            count: analyzedExcludedTotal,
                          },
                        ]
                      : []),
                  ];
                  const pendingDraftSubTabs = [
                    {
                      key: "script",
                      label: "待审核脚本",
                      count:
                        executionStatus?.totalByStage?.pendingDraftScript ??
                        pendingDraftScriptItems.length,
                      badge: unreadStageBadge("pendingDraftScript"),
                    },
                    {
                      key: "video",
                      label: "待审核视频",
                      count:
                        executionStatus?.totalByStage?.pendingDraftVideo ??
                        pendingDraftVideoItems.length,
                      badge: unreadStageBadge("pendingDraftVideo"),
                    },
                  ];
                  const showExecutionSubTabs =
                    currentStage.key === "analyzed" ||
                    currentStage.key === "pendingPrice" ||
                    currentStage.key === "pendingSample" ||
                    currentStage.key === "pendingDraft";

                  return (
                    <div style={{
                      flex: 1,
                      minHeight: 0,
                      border: "1px solid #E5E7EB",
                      borderRadius: 12,
                      overflow: "hidden",
                      backgroundColor: "#FFFFFF",
                      display: "flex",
                      flexDirection: "column"
                    }}>
                      <div
                        style={{
                          flex: 1,
                          minHeight: 0,
                          overflow: "hidden",
                          padding: "12px",
                          display: "flex",
                          flexDirection: "column",
                          gap: 8
                        }}
                      >
                          {executionLoading && (!executionStatus || visibleExecutionItems.length === 0) ? (
                            <div
                              style={{
                                fontSize: 12,
                                color: "#9CA3AF",
                                textAlign: "center",
                                paddingTop: 12
                              }}
                            >
                              加载执行进度中…
                            </div>
                          ) : executionError && (!executionStatus || visibleExecutionItems.length === 0) ? (
                            <div
                              style={{
                                fontSize: 12,
                                color: "#EF4444",
                                textAlign: "center",
                                paddingTop: 12
                              }}
                            >
                              {executionError}
                            </div>
                          ) : !executionStatus ? (
                            <div
                              style={{
                                fontSize: 12,
                                color: "#9CA3AF",
                                textAlign: "center",
                                paddingTop: 12
                              }}
                            >
                              暂无执行数据。
                            </div>
                          ) : (
                            <>
                              {/* 阶段 Tab 切换 + 已分析全库推荐/不推荐统计 */}
                              <div
                                style={{
                                  flexShrink: 0,
                                  display: "flex",
                                  flexWrap: "wrap",
                                  alignItems: "center",
                                  gap: 8,
                                  rowGap: 6,
                                }}
                              >
                                {stageDefs.map((stage) => {
                                  const isActive = stage.key === currentStage.key;
                                  const tabCount =
                                    stage.key === "analyzed"
                                      ? analyzedCandidatesTotal != null
                                        ? String(analyzedCandidatesTotal)
                                        : "…"
                                      : stage.key === "pendingPrice"
                                      ? String(pendingPricePendingTotal)
                                      : String(executionStatus?.totalByStage?.[stage.key] ?? stage.items.length);
                                  return (
                                    <button
                                      key={stage.key}
                                      type="button"
                                      onClick={() => {
                                        // 用户手动切 Tab 时取消自动定位
                                        executionLocateAbortRef.current?.abort();
                                        executionLocateAbortRef.current = null;
                                        executionLocateStageRef.current = null;
                                        executionLocateSubtabRef.current = null;
                                        setExecutionLocateState(null);
                                        setActiveExecutionStage(stage.key);
                                      }}
                                      style={{
                                        padding: "4px 10px",
                                        borderRadius: 999,
                                        border: isActive ? "1px solid #4F46E5" : "1px solid #E5E7EB",
                                        backgroundColor: isActive ? "#EEF2FF" : "#FFFFFF",
                                        color: isActive ? "#3730A3" : "#4B5563",
                                        fontSize: 12,
                                        cursor: "pointer",
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: 4,
                                      }}
                                    >
                                      <span>
                                        {stage.title}（{tabCount}）
                                      </span>
                                      <UnreadCountBadge
                                        count={unreadStageBadge(stage.key)}
                                        size="small"
                                        title="有新的红人沟通记录"
                                      />
                                    </button>
                                  );
                                })}
                                {EXECUTION_EXPORTABLE_STAGES.has(currentStage.key) ? (
                                  <button
                                    type="button"
                                    disabled={
                                      executionExportingStage === currentStage.key ||
                                      executionLoading
                                    }
                                    onClick={() => exportExecutionStage(currentStage.key)}
                                    style={{
                                      marginLeft: "auto",
                                      padding: "4px 12px",
                                      borderRadius: 8,
                                      border: "1px solid #D1D5DB",
                                      backgroundColor: "#FFFFFF",
                                      color: "#374151",
                                      fontSize: 12,
                                      cursor:
                                        executionExportingStage === currentStage.key ||
                                        executionLoading
                                          ? "not-allowed"
                                          : "pointer",
                                      opacity:
                                        executionExportingStage === currentStage.key ||
                                        executionLoading
                                          ? 0.6
                                          : 1,
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {executionExportingStage === currentStage.key
                                      ? "导出中…"
                                      : "导出 Excel"}
                                  </button>
                                ) : null}
                              </div>

                              {executionLocateState ? (
                                <div
                                  style={{
                                    flexShrink: 0,
                                    fontSize: 12,
                                    padding: "5px 10px",
                                    borderRadius: 8,
                                    marginBottom: 6,
                                    backgroundColor:
                                      executionLocateState.status === "locating" ||
                                      executionLocateState.status === "loading"
                                        ? "#EEF2FF"
                                        : "#FEF3C7",
                                    color:
                                      executionLocateState.status === "locating" ||
                                      executionLocateState.status === "loading"
                                        ? "#3730A3"
                                        : "#92400E",
                                  }}
                                >
                                  {executionLocateState.status === "locating"
                                    ? `正在定位红人 @${executionLocateState.handle}…`
                                    : executionLocateState.status === "loading"
                                    ? `正在加载列表定位红人 @${executionLocateState.handle}…`
                                    : executionLocateState.status === "notFound"
                                    ? `未在「执行进度 / 已分析」中找到红人 @${executionLocateState.handle}`
                                    : executionLocateState.status === "tooDeep"
                                    ? `红人 @${executionLocateState.handle} ${executionLocateState.message || "列表位置过深"}，自动定位未完成，请手动下滑加载后重试`
                                    : `定位红人 @${executionLocateState.handle} 失败：${executionLocateState.message || "未知错误"}`}
                                </div>
                              ) : null}

                              {showExecutionSubTabs ? (
                                <ExecutionProgressSubTabs
                                  tabs={
                                    currentStage.key === "analyzed"
                                      ? analyzedSubTabs
                                      : currentStage.key === "pendingSample"
                                      ? pendingSampleSubTabs
                                      : currentStage.key === "pendingDraft"
                                      ? pendingDraftSubTabs
                                      : pendingPriceSubTabs
                                  }
                                  activeKey={
                                    currentStage.key === "analyzed"
                                      ? activeAnalyzedSubTab
                                      : currentStage.key === "pendingSample"
                                      ? activePendingSampleSubTab
                                      : currentStage.key === "pendingDraft"
                                      ? activePendingDraftSubTab
                                      : activePendingPriceSubTab
                                  }
                                  onChange={
                                    currentStage.key === "analyzed"
                                      ? setActiveAnalyzedSubTab
                                      : currentStage.key === "pendingSample"
                                      ? setActivePendingSampleSubTab
                                      : currentStage.key === "pendingDraft"
                                      ? setActivePendingDraftSubTab
                                      : setActivePendingPriceSubTab
                                  }
                                />
                              ) : null}

                              {currentStage.key === "pendingPrice" &&
                              activePendingPriceSubTab === "pending" ? (
                                <div
                                  style={{
                                    flexShrink: 0,
                                    display: "flex",
                                    alignItems: "center",
                                    gap: 6,
                                    minHeight: 28,
                                  }}
                                >
                                  {pendingPriceSearchOpen ? (
                                    <form
                                      onSubmit={(event) => {
                                        event.preventDefault();
                                        void searchPendingPriceInfluencer();
                                      }}
                                      style={{
                                        display: "flex",
                                        alignItems: "center",
                                        gap: 6,
                                        width: "min(360px, 100%)",
                                      }}
                                    >
                                      <input
                                        ref={pendingPriceSearchInputRef}
                                        value={pendingPriceSearchQuery}
                                        onChange={(event) => {
                                          setPendingPriceSearchQuery(event.target.value);
                                          setPendingPriceSearchMessage("");
                                        }}
                                        onKeyDown={(event) => {
                                          if (event.key === "Escape") {
                                            setPendingPriceSearchOpen(false);
                                            setPendingPriceSearchMessage("");
                                          }
                                        }}
                                        aria-label="搜索并定位红人"
                                        placeholder="搜索用户名 / ID（跨全部 tab 定位）"
                                        style={{
                                          flex: 1,
                                          minWidth: 0,
                                          boxSizing: "border-box",
                                          height: 28,
                                          padding: "4px 8px",
                                          border: "1px solid #D1D5DB",
                                          borderRadius: 6,
                                          fontSize: 12,
                                          color: "#374151",
                                        }}
                                      />
                                      <button
                                        type="submit"
                                        disabled={pendingPriceSearchBusy}
                                        style={{
                                          padding: "4px 10px",
                                          borderRadius: 6,
                                          border: "1px solid #4F46E5",
                                          backgroundColor: "#EEF2FF",
                                          color: "#3730A3",
                                          fontSize: 11,
                                          cursor: pendingPriceSearchBusy
                                            ? "not-allowed"
                                            : "pointer",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        {pendingPriceSearchBusy ? "查找中…" : "定位"}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setPendingPriceSearchOpen(false);
                                          setPendingPriceSearchQuery("");
                                          setPendingPriceSearchMessage("");
                                        }}
                                        aria-label="关闭搜索"
                                        title="关闭搜索"
                                        style={{
                                          padding: "3px 7px",
                                          borderRadius: 6,
                                          border: "1px solid #E5E7EB",
                                          backgroundColor: "#FFFFFF",
                                          color: "#6B7280",
                                          fontSize: 14,
                                          lineHeight: 1,
                                          cursor: "pointer",
                                        }}
                                      >
                                        ×
                                      </button>
                                    </form>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => setPendingPriceSearchOpen(true)}
                                      aria-label="定位红人（跨全部 tab）"
                                      title="定位红人：待审核价格没有时，自动到其他 tab 查找"
                                      style={{
                                        padding: "4px 10px",
                                        borderRadius: 6,
                                        border: "1px solid #D1D5DB",
                                        backgroundColor: "#FFFFFF",
                                        color: "#374151",
                                        fontSize: 11,
                                        cursor: "pointer",
                                      }}
                                    >
                                      搜索用户名
                                    </button>
                                  )}
                                  {pendingPriceSearchMessage ? (
                                    <span
                                      style={{
                                        color: pendingPriceSearchMessage === "已定位"
                                          ? "#047857"
                                          : "#6B7280",
                                        fontSize: 11,
                                      }}
                                    >
                                      {pendingPriceSearchMessage}
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}

                              {/* 当前阶段的红人卡片列表 */}
                              <div
                                ref={executionProgressListRef}
                                style={{
                                  overflowAnchor: "none",
                                  flex: 1,
                                  minHeight: 0,
                                  overflowY: "auto",
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: 8,
                                }}
                              >
                                {(currentStage.key === "pendingDraft"
                                  ? visibleExecutionItems.length === 0
                                  : currentItems.length === 0) ? (
                                  <div
                                    style={{
                                      fontSize: 12,
                                      color:
                                        currentStage.key === "analyzed" && analyzedCandidatesError
                                          ? "#EF4444"
                                          : "#9CA3AF",
                                      display: "flex",
                                      flexDirection: "column",
                                      gap: 8,
                                      alignItems: "flex-start",
                                    }}
                                  >
                                    <span>
                                      {currentStage.key === "analyzed" && analyzedCandidatesLoading
                                        ? "加载已分析列表中…"
                                        : currentStage.key === "analyzed" && analyzedCandidatesError
                                        ? analyzedCandidatesError
                                        : "该阶段暂无红人。"}
                                    </span>
                                    {currentStage.key === "analyzed" && analyzedCandidatesError ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setAnalyzedCandidatesReadyCampaignId(null);
                                          setAnalyzedCandidatesError(null);
                                        }}
                                        style={{
                                          padding: "4px 12px",
                                          fontSize: 12,
                                          borderRadius: 8,
                                          border: "1px solid #E5E7EB",
                                          backgroundColor: "#FFFFFF",
                                          color: "#374151",
                                          cursor: "pointer",
                                        }}
                                      >
                                        重试
                                      </button>
                                    ) : null}
                                  </div>
                                ) : currentStage.key === "analyzed" ? (
                                  <>
                                    {activeAnalyzedSubTab === "recommended" ? (
                                      recommendedItems.length === 0 ? (
                                        <div style={{ fontSize: 12, color: "#9CA3AF", paddingLeft: 2 }}>
                                          暂无
                                        </div>
                                      ) : (
                                        recommendedItems.map((item) => (
                                          <ExecutionProgressRow
                                            key={
                                              item.candidateRowId != null
                                                ? `analyzed-${item.candidateRowId}`
                                                : item.id
                                            }
                                            stageKey="analyzed"
                                            item={item}
                                            needSample={needSampleFlag}
                                            busy={patchingIds.has(item.id)}
                                            patchExecution={patchExecution}
                                            precheckApproveQuote={precheckApproveQuote}
                                            executionUsernameSet={executionUsernameSet}
                                            highlightUsername={highlightExecutionUsername}
                                            unreadCount={unreadCardCount(item)}
                                          />
                                        ))
                                      )
                                    ) : activeAnalyzedSubTab === "notRecommended" ? (
                                      notRecommendedItems.length === 0 ? (
                                      <div style={{ fontSize: 12, color: "#9CA3AF", paddingLeft: 2 }}>
                                        暂无
                                      </div>
                                    ) : (
                                      notRecommendedItems.map((item) => (
                                        <ExecutionProgressRow
                                          key={
                                            item.candidateRowId != null
                                              ? `analyzed-${item.candidateRowId}`
                                              : item.id
                                          }
                                          stageKey="analyzed"
                                          item={item}
                                          needSample={needSampleFlag}
                                          busy={patchingIds.has(item.id)}
                                          patchExecution={patchExecution}
                                          executionUsernameSet={executionUsernameSet}
                                          highlightUsername={highlightExecutionUsername}
                                          unreadCount={unreadCardCount(item)}
                                        />
                                      ))
                                    )
                                    ) : analyzedExcludedLoading ? (
                                      <div style={{ fontSize: 12, color: "#9CA3AF", paddingLeft: 2 }}>
                                        加载中…
                                      </div>
                                    ) : analyzedExcludedError ? (
                                      <div style={{ fontSize: 12, color: "#DC2626", paddingLeft: 2 }}>
                                        加载失败：{analyzedExcludedError}
                                      </div>
                                    ) : analyzedExcludedItems.length === 0 ? (
                                      <div style={{ fontSize: 12, color: "#9CA3AF", paddingLeft: 2 }}>
                                        暂无
                                      </div>
                                    ) : (
                                      analyzedExcludedItems.map((item) => (
                                        <ExecutionProgressRow
                                          key={
                                            item.candidateRowId != null
                                              ? `excluded-${item.candidateRowId}`
                                              : `excluded-${item.id}`
                                          }
                                          stageKey="analyzed"
                                          item={item}
                                          needSample={needSampleFlag}
                                          busy={patchingIds.has(item.id)}
                                          patchExecution={patchExecution}
                                          precheckApproveQuote={precheckApproveQuote}
                                          executionUsernameSet={executionUsernameSet}
                                          highlightUsername={highlightExecutionUsername}
                                          unreadCount={unreadCardCount(item)}
                                        />
                                      ))
                                    )}
                                    {activeAnalyzedSubTab === "excluded" ? (
                                      analyzedExcludedNextId ? (
                                        <div
                                          ref={analyzedExcludedInfiniteSentinelRef}
                                          style={{ height: 1, flexShrink: 0, width: "100%" }}
                                          aria-hidden
                                        />
                                      ) : null
                                    ) : analyzedCandidatesNextBeforeId ? (
                                      <div
                                        ref={analyzedInfiniteSentinelRef}
                                        style={{ height: 1, flexShrink: 0, width: "100%" }}
                                        aria-hidden
                                      />
                                    ) : null}
                                    {activeAnalyzedSubTab === "excluded" ? (
                                      analyzedExcludedLoadingMore ? (
                                        <div
                                          style={{
                                            textAlign: "center",
                                            fontSize: 11,
                                            color: "#9CA3AF",
                                            padding: "6px 0 4px",
                                          }}
                                        >
                                          加载更多中…
                                        </div>
                                      ) : null
                                    ) : analyzedCandidatesLoadingMore ? (
                                      <div
                                        style={{
                                          textAlign: "center",
                                          fontSize: 11,
                                          color: "#9CA3AF",
                                          padding: "6px 0 4px",
                                        }}
                                      >
                                        加载更多中…
                                      </div>
                                    ) : null}
                                  </>
                                ) : currentStage.key === "pendingPrice" ? (
                                  <>
                                    {activePendingPriceSubTab === "country" && (
                                      <ExecutionProgressSubTabs activeKey={countryTab} onChange={setCountryTab} tabs={[
                                        { key: "missing", label: "待补充国家信息", count: missingCount },
                                        { key: "mismatch", label: "国家不匹配", count: mismatchCount }
                                      ]} />
                                    )}
                                    {activePendingPriceSubTab !== "rejected" ? (
                                      activeExecutionItems.length === 0 ? (
                                        <div style={{ fontSize: 12, color: "#9CA3AF", paddingLeft: 2 }}>
                                          暂无
                                        </div>
                                      ) : (
                                        visibleExecutionItems.map((item) => (
                                          <ExecutionProgressRow
                                            key={item.id}
                                            campaignId={resolvedCampaignId}
                                            stageKey="pendingPrice"
                                            item={item}
                                            needSample={needSampleFlag}
                                            busy={patchingIds.has(item.id)}
                                            patchExecution={patchExecution}
                                            precheckApproveQuote={precheckApproveQuote}
                                            executionUsernameSet={executionUsernameSet}
                                            highlightUsername={highlightExecutionUsername}
                                            unreadCount={unreadCardCount(item)}
                                            commentAnalysis={resolveCommentAnalysis(commentAnalysisMap, item)}
                                          />
                                        ))
                                      )
                                    ) : rejectedItems.length === 0 ? (
                                      <div style={{ fontSize: 12, color: "#9CA3AF", paddingLeft: 2 }}>
                                        暂无
                                      </div>
                                    ) : (
                                      visibleExecutionItems.map((item) => (
                                        <ExecutionProgressRow
                                          key={item.id}
                                          campaignId={resolvedCampaignId}
                                          stageKey="pendingPrice"
                                          item={item}
                                          needSample={needSampleFlag}
                                          busy={patchingIds.has(item.id)}
                                          patchExecution={patchExecution}
                                          executionUsernameSet={executionUsernameSet}
                                          highlightUsername={highlightExecutionUsername}
                                          unreadCount={unreadCardCount(item)}
                                          commentAnalysis={resolveCommentAnalysis(commentAnalysisMap, item)}
                                        />
                                      ))
                                    )}
                                  </>
                                ) : currentStage.key === "pendingSample" ? (
                                  visibleExecutionItems.length === 0 ? (
                                    <div style={{ fontSize: 12, color: "#9CA3AF", paddingLeft: 2 }}>
                                      该阶段暂无红人。
                                    </div>
                                  ) : (
                                    visibleExecutionItems.map((item) => (
                                      <ExecutionProgressRow
                                        key={item.id}
                                        campaignId={resolvedCampaignId}
                                        stageKey={
                                          activePendingSampleSubTab === "confirmInfo"
                                            ? "pendingShippingAddress"
                                            : "pendingSample"
                                        }
                                        item={item}
                                        needSample={needSampleFlag}
                                        busy={patchingIds.has(item.id)}
                                        patchExecution={patchExecution}
                                        executionUsernameSet={executionUsernameSet}
                                        highlightUsername={highlightExecutionUsername}
                                        unreadCount={unreadCardCount(item)}
                                      />
                                    ))
                                  )
                                ) : currentStage.key === "pendingDraft" ? (
                                  visibleExecutionItems.length === 0 ? (
                                    <div style={{ fontSize: 12, color: "#9CA3AF", paddingLeft: 2 }}>
                                      暂无
                                    </div>
                                  ) : (
                                    visibleExecutionItems.map((item) => (
                                      <ExecutionProgressRow
                                        key={item.id}
                                        campaignId={resolvedCampaignId}
                                        stageKey="pendingDraft"
                                        item={item}
                                        needSample={needSampleFlag}
                                        busy={patchingIds.has(item.id)}
                                        patchExecution={patchExecution}
                                        executionUsernameSet={executionUsernameSet}
                                        highlightUsername={highlightExecutionUsername}
                                        unreadCount={unreadCardCount(item)}
                                      />
                                    ))
                                  )
                                ) : (
                                  visibleExecutionItems.map((item) => (
                                    <ExecutionProgressRow
                                      key={item.id}
                                      campaignId={resolvedCampaignId}
                                      stageKey={currentStage.key}
                                      item={item}
                                      needSample={needSampleFlag}
                                      busy={patchingIds.has(item.id)}
                                      patchExecution={patchExecution}
                                      executionUsernameSet={executionUsernameSet}
                                      highlightUsername={highlightExecutionUsername}
                                      unreadCount={unreadCardCount(item)}
                                    />
                                  ))
                                )}
                                {currentStage.key !== "analyzed" &&
                                (currentStage.key === "pendingDraft"
                                  ? visibleExecutionItems.length <
                                    (executionStatus?.totalByStage?.[
                                      activePendingDraftSubTab === "video"
                                        ? "pendingDraftVideo"
                                        : "pendingDraftScript"
                                    ] ?? visibleExecutionItems.length)
                                  : currentItems.length < currentStageTotal) ? (
                                  <div
                                    ref={executionInfiniteSentinelRef}
                                    style={{ height: 1, flexShrink: 0, width: "100%" }}
                                    aria-hidden
                                  />
                                ) : null}
                                {currentStage.key !== "analyzed" && executionLoadingMore ? (
                                  <div
                                    style={{
                                      textAlign: "center",
                                      fontSize: 11,
                                      color: "#9CA3AF",
                                      padding: "6px 0 4px",
                                    }}
                                  >
                                    加载更多中…
                                  </div>
                                ) : null}
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                  );
                }

                // 工作笔记（执行阶段独立页签）：来自执行节奏 + 汇报配置
                if (isExecutionPhase && binComputerView === "notes") {
                  const config = executionConfig;
                  const influencersPerDay =
                    config?.influencersPerDay ?? executionStatus?.influencersPerDay ?? null;
                  const report = config?.reportConfig || null;
                  const keywordStrategy = config?.keywordStrategy || null;
                  const campaignSummary = config?.campaignSummary || null;
                  const influencerProfile = config?.influencerProfile || null;
                  const profileFollower =
                    campaignSummary?.followerRange ?? influencerProfile?.followerRange ?? null;
                  const profileView =
                    campaignSummary?.viewRange ?? influencerProfile?.viewRange ?? null;
                  const profileAccountType =
                    campaignSummary?.accountType ?? influencerProfile?.accountType ?? null;
                  const intervalHours = report?.intervalHours ?? null;
                  const reportTime = report?.reportTime || null;
                  const contentPreference = report?.contentPreference || null;
                  const includeMetrics = report?.includeMetrics || [];
                  const workNoteItems = showKeywordWorkNotes && Array.isArray(keywordWorkNotes)
                    ? keywordWorkNotes
                    : [];

                  return (
                    <div style={{
                      flex: 1,
                      minHeight: 0,
                      border: "1px solid #E5E7EB",
                      borderRadius: 12,
                      overflow: "hidden",
                      backgroundColor: "#FFFFFF",
                      display: "flex",
                      flexDirection: "column"
                    }}>
                      <div style={{
                        flex: 1,
                        minHeight: 0,
                        overflowY: "auto",
                        padding: "12px"
                      }}>
                        {executionConfigError ? (
                          <div style={{ fontSize: 12, color: "#EF4444" }}>
                            {executionConfigError}
                          </div>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                            <div style={{ fontSize: 12, color: "#4B5563", lineHeight: 1.7 }}>
                              <div style={{ fontWeight: 600, marginBottom: 6, color: "#374151" }}>
                                1、Campaign信息
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>产品链接：</span>
                                {campaignSummary?.productLink ?? "未设置"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>品牌：</span>
                                {campaignSummary?.brand ?? "未知"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>产品：</span>
                                {campaignSummary?.product ?? "未知"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>投放平台：</span>
                                {campaignSummary?.platform ?? "未设置"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>投放地区：</span>
                                {campaignSummary?.region ?? "未设置"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>发布时间段：</span>
                                {campaignSummary?.publishTimeRange ?? "未设置"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>总预算：</span>
                                {campaignSummary?.totalBudget ?? campaignSummary?.budget ?? "未设置"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>佣金：</span>
                                {campaignSummary?.commission ?? "未设置"}
                              </div>
                              {campaignSummary?.pricingStrategy && <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>单位红人报价策略：</span>
                                {campaignSummary.pricingStrategy}
                              </div>}
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>单位红人可接受最高报价：</span>
                                {campaignSummary?.quoteLimit ?? "无限制"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>交付结果：</span>
                                <span
                                  style={{
                                    whiteSpace: campaignSummary?.deliverables
                                      ? "pre-wrap"
                                      : undefined,
                                  }}
                                >
                                  {campaignSummary?.deliverables ?? "未设置"}
                                </span>
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>红人粉丝量要求：</span>
                                {profileFollower || "未设置"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>红人播放量要求：</span>
                                {profileView || "未设置"}
                              </div>
                              <div style={{ marginBottom: 12 }}>
                                <span style={{ fontWeight: 600 }}>红人帐号类型要求：</span>
                                <span style={{ whiteSpace: "pre-wrap" }}>{profileAccountType || "未设置"}</span>
                              </div>

                              <div style={{ fontWeight: 600, marginBottom: 6, color: "#374151" }}>
                                2、Campaign执行要求
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>执行节奏：</span>
                                {influencersPerDay
                                  ? `每天联系 ${influencersPerDay} 位红人`
                                  : "尚未设置每天联系的红人数量"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>Campaign 状态：</span>
                                {config?.statusLabel ||
                                  (config?.status === "paused"
                                    ? "已暂停"
                                    : config?.status === "completed"
                                      ? "已完成"
                                      : config?.status === "running_passive"
                                        ? "只按名单分析联系红人"
                                        : config?.status === "running"
                                          ? "自主分析联系红人"
                                          : "尚未获取")}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>汇报频率：</span>
                                {intervalHours
                                  ? `每 ${intervalHours} 小时汇报一次`
                                  : "尚未设置汇报频率"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>汇报时间：</span>
                                {reportTime ? `每日 ${reportTime}` : "尚未设置具体汇报时间"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>汇报形式：</span>
                                {contentPreference === "brief"
                                  ? "简要汇总"
                                  : contentPreference === "detailed"
                                  ? "详细报告"
                                  : contentPreference === "summary_only"
                                  ? "仅汇总数字"
                                  : "尚未设置汇报形式"}
                              </div>
                              <div style={{ marginBottom: 4 }}>
                                <span style={{ fontWeight: 600 }}>重点指标：</span>
                                {(() => {
                                  const metricLabelMap = {
                                    pending_price_count: "待审核价格数量",
                                    pending_sample_count: "待寄样品数量",
                                    pending_draft_count: "待审核草稿数量",
                                    published_count: "已发布视频数量",
                                  };
                                  return Array.isArray(includeMetrics) && includeMetrics.length > 0
                                    ? includeMetrics.map((k) => metricLabelMap[k] ?? k).join("，")
                                    : "当前日报中未配置额外指标";
                                })()}
                              </div>
                              <div style={{ marginBottom: 8 }}>
                                <span style={{ fontWeight: 600 }}>红人搜索关键词策略：</span>
                                {keywordStrategy || "暂无"}
                              </div>
                            </div>
                            {workNoteItems.length > 0 && (
                              <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 8 }}>
                                {workNoteItems
                                  .slice()
                                  .sort(
                                    (a, b) =>
                                      new Date(b?.time || 0).getTime() -
                                      new Date(a?.time || 0).getTime()
                                  )
                                  .map((item, idx) => {
                                    const timeLabel = formatWorkNoteDateTime(item?.time);
                                    const keyword = item?.keyword || "（未命名关键词）";
                                    const reason = item?.reasonText || "基于当前 campaign 的执行目标选择该关键词。";
                                    const resultText = formatKeywordWorkNoteResult(item);
                                    const failedText = item?.status === "failed" ? "本轮未成功完成，系统将继续优化后续搜索。" : "";
                                    const libraryLabel =
                                      item?.libraryLabel ||
                                      workNoteInfluencerLibraryLabel(item?.platform);
                                    return (
                                      <div key={`work-note-${item?.taskId || idx}`} style={{ fontSize: 12, color: "#4B5563", lineHeight: 1.7 }}>
                                        {`${timeLabel}，在${libraryLabel}开始搜索“${keyword}”。选择原因：${reason}${resultText ? `。${resultText}` : "。"}`}
                                        {failedText ? ` ${failedText}` : ""}
                                      </div>
                                    );
                                  })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }

                const panelWorkLiveThinking = workLiveThinking;
                if (!workLiveHasRenderableContent(panelWorkLiveThinking)) {
                  const waitLabel = "暂无工作实况（等待 Agent 开始浏览与分析）…";
                  return (
                    <div style={{
                      padding: "40px 20px",
                      textAlign: "center",
                      color: "#9CA3AF",
                      fontSize: 14
                    }}>
                      {waitLabel}
                    </div>
                  );
                }

                const { browserSteps, influencerAnalyses } =
                  panelWorkLiveThinking || {};
                const lastMessage = messages[messages.length - 1];

                // ---------- 工作实况（执行阶段）：红人画像分析实时回传 ----------
                
                // 红人匹配分析数据：优先使用 SSE 实时累积的 influencerAnalyses，否则从消息内容解析
                let influencerMatches = [];
                if (influencerAnalyses && influencerAnalyses.length > 0) {
                  influencerMatches = [...influencerAnalyses]
                    .sort((a, b) => {
                      const ao = Number(a?.order || 0);
                      const bo = Number(b?.order || 0);
                      if (ao && bo && ao !== bo) return ao - bo;
                      const at = new Date(a?.timestamp || 0).getTime();
                      const bt = new Date(b?.timestamp || 0).getTime();
                      return at - bt;
                    })
                    .map((inf) => ({
                      avatar: inf.avatar || '',
                      profileUrl: inf.profileUrl || '',
                      platform: inf.platform || 'TikTok',
                      id: inf.id || '',
                      name: inf.name || '',
                      followers: inf.followers || '0',
                      views: inf.views || '0',
                      reason: inf.reason || '',
                      isRecommended: inf.isRecommended,
                      analysis: inf.analysis || '',
                      score: inf.score
                    }));
                } else if (lastMessage?.content) {
                  const influencerRegex = /\[INFLUENCER:([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^:]*?):([^\]]*?)\]/g;
                  let match;
                  while ((match = influencerRegex.exec(lastMessage.content)) !== null) {
                    influencerMatches.push({
                      avatar: match[1],
                      profileUrl: match[2],
                      platform: match[3],
                      id: match[4],
                      name: match[5],
                      followers: match[6],
                      views: match[7],
                      reason: match[8],
                      isRecommended: match[9] === '1' ? true : (match[9] === '0' ? false : null),
                      analysis: match[10] ? match[10].replace(/；/g, ':') : null,
                      score: null
                    });
                  }
                }

                // 只显示分析红人匹配度步骤（流式展示）
                const analyzeMatchSteps = browserSteps?.filter(step => step.id === 'analyze_match') || [];

                return (
                  <div style={{
                    flex: 1,
                    minHeight: 0,
                    display: "flex",
                    flexDirection: "column"
                  }}>
                    {/* 工作实况：LLM 红人画像分析实时回传（占满整栏） */}
                    <div style={{
                      flex: 1,
                      minHeight: 0,
                      border: "1px solid #E5E7EB",
                      borderRadius: 12,
                      overflow: "hidden",
                      backgroundColor: "#FFFFFF",
                      display: "flex",
                      flexDirection: "column"
                    }}>
                      <div style={{
                        flex: 1,
                        minHeight: 0,
                        overflowY: "auto",
                        padding: "12px"
                      }}>
                        {/* 红人画像确认文档：为每位红人输出一段结构化分析，并在顶部补充用户名/链接/推荐结论 */}
                        {influencerMatches.length > 0 && (
                          <div style={{ marginTop: 4 }}>
                            {influencerMatches.map((inf, idx) => (
                              <div
                                key={`doc-${inf.id || idx}-${idx}`}
                                style={{
                                  paddingTop: idx === 0 ? 0 : 12,
                                  marginTop: idx === 0 ? 0 : 12,
                                  borderTop: idx === 0 ? "none" : "1px solid #E5E7EB"
                                }}
                              >
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                                  <div style={{ fontSize: 13, fontWeight: 600, color: "#111827" }}>
                                    {inf.profileUrl ? (
                                      <a href={inf.profileUrl} target="_blank" rel="noopener noreferrer" style={{ color: "inherit", textDecoration: "none" }}>
                                        @{inf.id || inf.name}
                                      </a>
                                    ) : (
                                      `@${inf.id || inf.name}`
                                    )}
                                  </div>
                                  <div style={{ fontSize: 11, color: "#6B7280" }}>
                                    {inf.isRecommended === true
                                      ? "✅ 推荐"
                                      : inf.isRecommended === false
                                      ? "❌ 不推荐"
                                      : "⏳ 分析中"}
                                  </div>
                                </div>
                                {/* 中段：各个维度的详细分析（来自 LLM 输出的结构化 Markdown 文本） */}
                                {inf.analysis && (
                                  <SafeMarkdown
                                    style={{
                                      fontSize: 12,
                                      color: "#1F2937",
                                      lineHeight: 1.7,
                                      wordBreak: "break-word",
                                    }}
                                  >
                                    {inf.analysis}
                                  </SafeMarkdown>
                                )}
                                {/* 底部：基于 isRecommended / score / reason 的结论小结 */}
                                {(inf.isRecommended != null || inf.score != null || inf.reason) && (
                                  <div
                                    style={{
                                      marginTop: 8,
                                      paddingTop: 6,
                                      borderTop: "1px solid #E5E7EB",
                                      fontSize: 12,
                                      color: "#374151"
                                    }}
                                  >
                                    <div style={{ fontWeight: 600, marginBottom: 4 }}>结论</div>
                                    {inf.score != null && (
                                      <div style={{ marginBottom: 2 }}>
                                        匹配度：{inf.score}/100
                                      </div>
                                    )}
                                    <div style={{ marginBottom: inf.reason ? 2 : 0 }}>
                                      推荐结论：
                                      {inf.isRecommended === true
                                        ? "✅ 推荐"
                                        : inf.isRecommended === false
                                        ? "❌ 不推荐"
                                        : "⏳ 分析中"}
                                    </div>
                                    {inf.reason && (
                                      <div>
                                        理由：{inf.reason}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}

                        {/* 当前正在分析但还未形成红人卡片的流式文档（可选） */}
                        {(() => {
                          if (!analyzeMatchSteps || analyzeMatchSteps.length === 0) return null;
                          // 找到一个“正在分析中但还没有出现在 influencerMatches 里的红人”
                          const pendingStep = analyzeMatchSteps
                            .filter(s => s && typeof s.detail === 'string' && s.detail.trim())
                            .sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0))
                            .slice(-1)[0];
                          if (!pendingStep || !pendingStep.detail) return null;

                          const analyzingId = pendingStep.stats?.analyzing;
                          const alreadyInMatches = analyzingId &&
                            influencerMatches.some(inf => inf.id === analyzingId || inf.name === analyzingId);
                          if (alreadyInMatches) return null;

                          return (
                            <div
                              style={{
                              marginTop: influencerMatches.length > 0 ? 16 : 0,
                              paddingTop: influencerMatches.length > 0 ? 12 : 0,
                              borderTop: influencerMatches.length > 0 ? "1px solid #E5E7EB" : "none",
                              fontSize: 12,
                              color: "#1F2937",
                              lineHeight: 1.7,
                                wordBreak: "break-word",
                              }}
                            >
                              {analyzingId && (
                                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                                  @{analyzingId}（分析中）
                                </div>
                              )}
                              <SafeMarkdown style={{ fontSize: 12, color: "#1F2937", lineHeight: 1.7 }}>
                              {pendingStep.detail}
                              </SafeMarkdown>
                            </div>
                          );
                        })()}
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
        )}
      </div>

      {rechargeModalOpen && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 10000,
            background: "rgba(255, 255, 255, 0.65)",
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            boxSizing: "border-box",
          }}
          onClick={() => setRechargeModalOpen(false)}
        >
          <div
            role="dialog"
            aria-labelledby="recharge-modal-title"
            style={{
              width: "100%",
              maxWidth: 380,
              background: "#FFFFFF",
              border: "1px solid #E5E7EB",
              borderRadius: 14,
              padding: "28px 24px",
              boxShadow:
                "0 0 0 1px rgba(15, 23, 42, 0.04), 0 12px 40px rgba(15, 23, 42, 0.08)",
              boxSizing: "border-box",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              id="recharge-modal-title"
              style={{
                color: "#111827",
                fontSize: 17,
                fontWeight: 600,
                marginBottom: 6,
                letterSpacing: "-0.02em",
              }}
            >
              充值请联系 Maxin AI 销售
            </div>
            <div
              style={{
                color: "#6B7280",
                fontSize: 13,
                marginBottom: 22,
                lineHeight: 1.55,
              }}
            >
              当前支持线下签约与对公转账。如需充值或开具发票，请联系您的 Maxin AI 客户经理。
            </div>
            <button
              type="button"
              onClick={() => setRechargeModalOpen(false)}
              style={{
                width: "100%",
                padding: "11px 12px",
                borderRadius: 10,
                border: "1px solid #E5E7EB",
                background: "#FFFFFF",
                color: "#111827",
                fontSize: 14,
                fontWeight: 500,
                cursor: "pointer",
              }}
            >
              知道了
            </button>
          </div>
        </div>
      )}

      <AccountBillingPanel open={billingPanelOpen} onClose={() => setBillingPanelOpen(false)} />
      {aboutModalOpen && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 10000,
            background: "rgba(255, 255, 255, 0.65)",
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            boxSizing: "border-box",
          }}
          onClick={() => setAboutModalOpen(false)}
        >
          <div
            role="dialog"
            aria-labelledby="about-modal-title"
            style={{
              width: "100%",
              maxWidth: 460,
              background: "#FFFFFF",
              border: "1px solid #E5E7EB",
              borderRadius: 14,
              padding: "28px 24px",
              boxShadow:
                "0 0 0 1px rgba(15, 23, 42, 0.04), 0 12px 40px rgba(15, 23, 42, 0.08)",
              boxSizing: "border-box",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              id="about-modal-title"
              style={{
                color: "#111827",
                fontSize: 17,
                fontWeight: 600,
                marginBottom: 18,
                letterSpacing: "-0.02em",
              }}
            >
              关于我们
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              {[
                { label: "公司名字", value: "深圳市咩嘻科技有限公司" },
                {
                  label: "公司业务",
                  value: "基于ai agent帮助广告主实现红人营销业务全自动化",
                },
                {
                  label: "公司注册地址",
                  value:
                    "深圳市南山区粤海街道科技园社区科苑路8号讯美科技广场3号楼14195",
                },
                { label: "公司纳税识别号", value: "91440300MAEUTDFL0Y" },
              ].map((item) => (
                <div key={item.label}>
                  <div
                    style={{
                      color: "#9CA3AF",
                      fontSize: 12,
                      marginBottom: 4,
                      letterSpacing: "0.02em",
                    }}
                  >
                    {item.label}
                  </div>
                  <div
                    style={{
                      color: "#111827",
                      fontSize: 14,
                      lineHeight: 1.55,
                      wordBreak: "break-word",
                    }}
                  >
                    {item.value}
                  </div>
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setAboutModalOpen(false)}
              style={{
                width: "100%",
                marginTop: 24,
                padding: "11px 12px",
                borderRadius: 10,
                border: "1px solid #E5E7EB",
                background: "#FFFFFF",
                color: "#111827",
                fontSize: 14,
                fontWeight: 500,
                cursor: "pointer",
              }}
            >
              知道了
            </button>
          </div>
        </div>
      )}
      <AdminAccountPanel
        open={adminAccountPanelOpen && !!authUser?.isAdmin}
        initialTab={adminAccountPanelTab}
        onClose={() => setAdminAccountPanelOpen(false)}
        onAccountCreated={() => setSwitchUsers([])}
        onBalanceChanged={(topUp) => {
          if (topUp?.companyName === authUser?.companyName) {
            setAuthUser((old) => old ? {
              ...old,
              balance: { amount: topUp.balanceAfter, currency: "USD" },
            } : old);
          }
        }}
      />

      {loginOpen && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 10000,
            background: "rgba(255, 255, 255, 0.65)",
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            boxSizing: "border-box",
          }}
        >
          <form
            onSubmit={submitLogin}
            style={{
              width: "100%",
              maxWidth: 380,
              background: "#FFFFFF",
              border: "1px solid #E5E7EB",
              borderRadius: 14,
              padding: "28px 24px",
              boxShadow:
                "0 0 0 1px rgba(15, 23, 42, 0.04), 0 12px 40px rgba(15, 23, 42, 0.08)",
              boxSizing: "border-box",
            }}
          >
            <div
              style={{
                color: "#111827",
                fontSize: 17,
                fontWeight: 600,
                marginBottom: 6,
                letterSpacing: "-0.02em",
              }}
            >
              登录 Maxin AI
            </div>
            <div
              style={{
                color: "#6B7280",
                fontSize: 12,
                marginBottom: 22,
                lineHeight: 1.55,
              }}
            >
              请输入Maxin AI销售提供的账户信息
            </div>
            <label
              style={{
                display: "block",
                fontSize: 12,
                fontWeight: 500,
                color: "#6B7280",
                marginBottom: 6,
              }}
            >
              公司名
            </label>
            <input
              value={loginCompany}
              onChange={(e) => setLoginCompany(e.target.value)}
              autoComplete="organization"
              style={{
                width: "100%",
                marginBottom: 14,
                padding: "11px 12px",
                borderRadius: 10,
                border: "1px solid #E5E7EB",
                background: "#FAFAFA",
                color: "#111827",
                fontSize: 14,
                boxSizing: "border-box",
                outline: "none",
              }}
            />
            <label
              style={{
                display: "block",
                fontSize: 12,
                fontWeight: 500,
                color: "#6B7280",
                marginBottom: 6,
              }}
            >
              用户名
            </label>
            <input
              value={loginUser}
              onChange={(e) => setLoginUser(e.target.value)}
              autoComplete="username"
              style={{
                width: "100%",
                marginBottom: 14,
                padding: "11px 12px",
                borderRadius: 10,
                border: "1px solid #E5E7EB",
                background: "#FAFAFA",
                color: "#111827",
                fontSize: 14,
                boxSizing: "border-box",
                outline: "none",
              }}
            />
            <label
              style={{
                display: "block",
                fontSize: 12,
                fontWeight: 500,
                color: "#6B7280",
                marginBottom: 6,
              }}
            >
              密码（6 位数字）
            </label>
            <input
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={6}
              value={loginPass}
              onChange={(e) => setLoginPass(e.target.value.replace(/\D/g, "").slice(0, 6))}
              autoComplete="current-password"
              style={{
                width: "100%",
                marginBottom: 8,
                padding: "11px 12px",
                borderRadius: 10,
                border: "1px solid #E5E7EB",
                background: "#FAFAFA",
                color: "#111827",
                fontSize: 14,
                boxSizing: "border-box",
                outline: "none",
                letterSpacing: "0.12em",
              }}
            />
            {loginErr ? (
              <div style={{ color: "#DC2626", fontSize: 12, marginTop: 4 }}>{loginErr}</div>
            ) : null}
            <div style={{ display: "flex", gap: 10, marginTop: 20, justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={() => {
                  setLoginOpen(false);
                  setLoginErr("");
                  pendingSendRef.current = null;
                }}
                style={{
                  padding: "9px 16px",
                  fontSize: 13,
                  color: "#6B7280",
                  background: "#FFFFFF",
                  border: "1px solid #E5E7EB",
                  borderRadius: 10,
                  cursor: "pointer",
                }}
              >
                取消
              </button>
              <button
                type="submit"
                disabled={loginBusy}
                style={{
                  padding: "9px 20px",
                  fontSize: 13,
                  fontWeight: 600,
                  color: "#FFFFFF",
                  background: loginBusy ? "#9CA3AF" : "#111827",
                  border: "none",
                  borderRadius: 10,
                  cursor: loginBusy ? "not-allowed" : "pointer",
                }}
              >
                {loginBusy ? "登录中…" : "登录"}
              </button>
            </div>
          </form>
        </div>
      )}

      <style jsx>{`
        @keyframes fadeIn {
          from {
            opacity: 0;
            transform: translateY(4px);
          }
          to {
            opacity: 1;
            transform: translateY(0);
          }
        }
        @keyframes pulse {
          0%, 100% {
            opacity: 1;
          }
          50% {
            opacity: 0.7;
          }
        }
        .thinking-step-running {
          animation: pulse 2s ease-in-out infinite;
        }
      `}</style>
    </div>
  );
}
