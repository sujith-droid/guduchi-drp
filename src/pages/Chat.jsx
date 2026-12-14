import { useState, useEffect, useRef, useCallback, useLayoutEffect } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { base44 } from "@/api/base44Client";
import { queryClientInstance } from "@/lib/query-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Send, ImagePlus, ArrowLeft, Mic, Square, Paperclip, FileText, LayoutTemplate, X, Check, CheckCheck, Phone, Download, Trash2, Pencil, Reply, Search, Camera } from "lucide-react";
import moment from "moment-timezone";
import { motion } from "framer-motion";
import { toast } from "sonner";
import { useAuth } from "@/lib/AuthContext";
import { isPatientRole, isAdminRole, isViewerRole } from "@/lib/roles";
import { usePullToRefresh } from "../hooks/usePullToRefresh";
import ChatAttachButton from "@/components/chat/ChatAttachButton";
import ChatWebcamButton from "@/components/chat/ChatWebcamButton";
import { compressImage } from "@/lib/compressImage";
import { detectPlatform, isMobileApp } from "@/lib/platform";
import PullToRefreshIndicator from "../components/PullToRefreshIndicator";
import { invokeFunction } from "@/lib/invokeFunction";
import { appParams } from "@/lib/app-params";
import ChatLoadError from "@/components/chat/ChatLoadError";
import AdminChatHistoryButton from "@/components/chat/AdminChatHistoryButton";

// Short text used to quote a message inside a reply
const replySnippet = (msg) =>
  (msg?.message || (msg?.image_url ? "📷 Photo" : msg?.audio_url ? "🎤 Voice message" : "") || "").slice(0, 200) || undefined;

export default function Chat() {
  const { convId: convIdParam } = useParams();
  const navigate = useNavigate();

  const { user } = useAuth();
  const [messages, setMessages] = useState([]);
  const [newMsg, setNewMsg] = useState("");
  const [sending, setSending] = useState(false);
  // Touch devices open the native camera through a file input; desktop browsers
  // ignore that hint and just show a file picker, so computers get a webcam dialog.
  // Inside the native app WebView, the `capture` attribute on <input> is ignored,
  // so we fall back to a getUserMedia webcam dialog there.
  const [hasCamera] = useState(() => typeof window !== "undefined" && (detectPlatform() !== "web" || !!window.matchMedia?.("(pointer: coarse)").matches));
  const [useWebcam] = useState(() => typeof window !== "undefined" && isMobileApp());
  const [chatPartner, setChatPartner] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [loading, setLoading] = useState(true);
  const messagesEnd = useRef(null);
  const [templates, setTemplates] = useState([]);
  const [showTemplates, setShowTemplates] = useState(false);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const recordingTimerRef = useRef(null);
  const [unreadMap, setUnreadMap] = useState({});
  const [partnerPhone, setPartnerPhone] = useState(null);
  const [editingMsgId, setEditingMsgId] = useState(null);
  const [editText, setEditText] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [conversationError, setConversationError] = useState("");
  const [messageError, setMessageError] = useState("");
  const [messageCursor, setMessageCursor] = useState(null);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [replyToMsg, setReplyToMsg] = useState(null);
  const [actionsMsgId, setActionsMsgId] = useState(null);
  const [convSearch, setConvSearch] = useState("");
  const [coachFilter, setCoachFilter] = useState("");
  const [showInactiveOnly, setShowInactiveOnly] = useState(false);
  const prevMsgCount = useRef(0);
  const scrollContainerRef = useRef(null);

  // activeConvId comes from URL param
  const activeConvId = convIdParam ? decodeURIComponent(convIdParam) : null;

  // Route chat operations through backend functions for mobile-OTP users.
  // Direct SDK entity calls fail with 401 because the AdminSession UUID
  // is not a valid Base44 platform token.
  const chatApi = async (action, payload = {}) => {
    const adminToken = localStorage.getItem("admin_session_token");
    const fnName = isPatientRole(resolveRole()) ? "patientApi" : "doctorApi";
    // Retry on 429 (rate limit) with exponential backoff — concurrent calls
    // (dashboard, notifications, chat) can cause rate-limit rejections.
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await invokeFunction(fnName, { adminToken, action, ...payload });
      } catch (e) {
        lastError = e;
        if (e?.status === 401) throw e;
        if (e?.status === 429 && attempt < 2) {
          await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        throw e;
      }
    }
    throw lastError;
  };

  // Upload a chat attachment through a backend function. The browser's own
  // integration upload is rejected for mobile-OTP sessions (the session token
  // isn't a platform token), so the function validates the session server-side.
  const uploadChatFile = async (file) => {
    const adminToken = localStorage.getItem("admin_session_token");
    const form = new FormData();
    form.append("adminToken", adminToken || "");
    form.append("file", file);
    const response = await fetch(`/api/apps/${appParams.appId}/functions/uploadChatFile`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    const res = await response.json();
    if (!response.ok || res.error || !res.file_url) throw new Error(res.error || "Upload failed");
    return res;
  };

  useEffect(() => {
    if (user) initChat();
  }, [user?.id, user?.role]);

  useEffect(() => {
    if (!activeConvId || !user) return;
    // Clear messages immediately when switching conversations so stale
    // messages from the previous chat don't briefly render (or persist
    // if the new fetch fails).
    setMessages([]);
    setChatPartner(null);
    setMessageError("");
    setMessageCursor(null);
    setHasOlderMessages(false);
    loadMessages();
    // Poll for new messages every 10 seconds. The SDK realtime subscription
    // (base44.entities.ChatMessage.subscribe) does NOT work for OTP-authenticated
    // users — the AdminSession UUID is not a valid Base44 platform token, so
    // the WebSocket connection silently fails. Polling is the reliable
    // fallback so the receiver sees new messages without a manual reload.
    // 10s (not 5s) to stay well under rate limits with concurrent users.
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") loadMessages(true);
    }, 10000);
    // When the receiver's tab becomes visible again, immediately reload and
    // mark messages as read — so double ticks (✓✓) only appear once they
    // actually see the chat, not while the tab was hidden in the background.
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") loadMessages(true);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [activeConvId, user]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 150;
    const hasNewMessages = messages.length > prevMsgCount.current;
    // Only auto-scroll if new messages arrived AND the user is near the bottom
    // (or the new message is from the current user — they just sent it).
    if (hasNewMessages && (isNearBottom || messages[messages.length - 1]?.sender_email === user?.email)) {
      messagesEnd.current?.scrollIntoView({ behavior: "smooth" });
    }
    prevMsgCount.current = messages.length;
  }, [messages]);

  const handleRefresh = useCallback(async () => {
    await initChat();
  }, [user]);

  const scrollRef = useRef(null);
  useLayoutEffect(() => {
    scrollRef.current = document.getElementById("main-scroll");
  }, []);
  const { pullDistance, isRefreshing } = usePullToRefresh(handleRefresh, { scrollRef, enabled: !activeConvId });

  const initChat = async () => {
    setLoading(true);
    setConversationError("");
    try {
      await loadConversations(user);
      if (user.role === 'doctor' || isViewerRole(user.role)) {
        try {
          const adminToken = localStorage.getItem("admin_session_token");
          const res = await invokeFunction("doctorApi", { adminToken, action: "getTemplates" });
          setTemplates(res.templates || []);
        } catch (e) {
          console.error("Failed to load templates", e);
        }
      }
    } catch (e) {
      console.error("Failed to load chat", e);
      const status = e?.status;
      if (status === 401) {
        localStorage.removeItem("admin_session_token");
        localStorage.removeItem("cached_user");
        navigate("/login", { replace: true });
        return;
      }
      setConversationError("Conversations could not be loaded. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  // Resolve the user's role from React state, falling back to the cached
  // user in localStorage. During the gap between the cached user being
  // restored (which may have a null role if the record predates the role
  // field) and adminMe returning the full user, user?.role can be undefined.
  const resolveRole = () => {
    if (user?.role) return user.role;
    try { return JSON.parse(localStorage.getItem("cached_user") || "{}").role; } catch { return null; }
  };

  const loadConversations = async (me) => {
    const role = me?.role || resolveRole();
    const doctorSide = !isPatientRole(role);
    const admin = isAdminRole(role);

    if (admin) {
      // Admin: load ALL patient–health coach conversations via backend
      // (admin session token is a UUID, not a platform token — SDK calls
      // from the frontend get 401, so we go through a service-role function)
      const adminToken = localStorage.getItem("admin_session_token");
      const data = await queryClientInstance.fetchQuery({
        queryKey: ["adminChatConversations", me.id],
        staleTime: 30000,
        retry: false,
        queryFn: async () => {
          const res = await invokeFunction("adminGetChatConversations", { adminToken });
          if (res.error) throw new Error(res.error);
          return res;
        },
      });
      // Deduplicate by conversation ID — a patient with multiple assignments
      // (e.g. an old inactive one) to the same coach produces duplicate
      // entries with the same key, which React warns about.
      const seen = new Map();
      for (const c of (data.conversations || [])) {
        const cid = [c.patient_email, c.doctor_email].sort().join("_");
        const prev = seen.get(cid);
        if (!prev || (c.latest_time && (!prev.latest_time || new Date(c.latest_time) > new Date(prev.latest_time)))) {
          seen.set(cid, { ...c, id: cid });
        }
      }
      setConversations([...seen.values()]);
      return;
    }

    if (doctorSide) {
      const data = await chatApi("getConversations");
      const convList = (data.assignments || []).map((a) => {
        const cid = [a.patient_email, a.doctor_email].sort().join("_");
        return {
          id: cid,
          conversation_id: cid,
          patient_email: a.patient_email,
          doctor_email: a.doctor_email,
          patient_name: a.patient_name || a.patient_email,
          patient_id: a.patient_id || null,
          latest_message: a.last_message || null,
          latest_time: a.last_message_date || null,
        };
      });
      // Deduplicate by conversation ID — if a patient has multiple assignments
      // (e.g. an old inactive one that slipped through), only show one entry.
      const seen = new Set();
      const unique = convList.filter((c) => {
        if (seen.has(c.id)) return false;
        seen.add(c.id);
        return true;
      });
      setConversations(unique);
      setUnreadMap(data.unreadMap || {});
      return;
    }

    // Patient flow — list assigned doctors
    const data = await chatApi("getConversations");
    setConversations(data.conversations || []);
    setUnreadMap(data.unreadMap || {});

    if (!convIdParam && (data.conversations || []).length === 1) {
      const a = data.conversations[0];
      const cId = [a.patient_email, a.doctor_email].sort().join("_");
      navigate(`/chat/${encodeURIComponent(cId)}`, { replace: true });
    }
  };

  // Derive chatPartner from activeConvId + conversations
  useEffect(() => {
    if (!activeConvId || !user || conversations.length === 0) return;
    const match = conversations.find((a) => {
      const cId = [a.patient_email, a.doctor_email].sort().join("_");
      return cId === activeConvId;
    });
    if (match) {
      setChatPartner(
        isAdminRole(user.role)
          ? { name: `${match.patient_name} ↔ ${match.doctor_name}`, email: match.patient_email, patientEmail: match.patient_email, doctorEmail: match.doctor_email, patientName: match.patient_name, doctorName: match.doctor_name, patientId: match.patient_id }
          : !isPatientRole(user.role)
          ? { name: match.patient_name, email: match.patient_email, patientId: match.patient_id }
          : { name: match.doctor_name, email: match.doctor_email }
      );
    }
  }, [activeConvId, conversations, user]);

  // Fetch the chat partner's phone number so the Call button can dial it.
  // Patients never see their Health Coach's number, so skip the lookup for them.
  useEffect(() => {
    setPartnerPhone(null);
    if (!chatPartner?.email || isPatientRole(user?.role)) return;
    const adminToken = localStorage.getItem("admin_session_token");
    invokeFunction("getUserPhone", { target_email: chatPartner.email, adminToken })
      .then((data) => {
        if (data?.phone) setPartnerPhone(data.phone);
        if (data?.full_name || data?.display_name) setChatPartner((prev) => prev ? { ...prev, name: data.display_name || data.full_name } : prev);
      })
      .catch(() => {});
  }, [chatPartner?.email]);

  const loadMessages = async (silent = false) => {
    if (!activeConvId) return;
    if (!silent) setMessagesLoading(true);
    try {
      let msgs;
      if (user && isAdminRole(user.role)) {
        const adminToken = localStorage.getItem("admin_session_token");
        const data = await invokeFunction("adminGetChatConversations", { adminToken, conversationId: activeConvId });
        msgs = data.messages || [];
        if (!silent) {
          setMessageCursor(data.next_cursor || null);
          setHasOlderMessages(!!data.has_more);
        }
        setMessageError("");
      } else {
        const data = await chatApi("getMessages", { conversationId: activeConvId });
        msgs = data.messages || [];
      }
      // Merge server messages with any pending optimistic messages that
      // haven't been confirmed by the server yet (prevents race condition
      // where a just-sent message isn't indexed yet and gets wiped)
      setMessages(prev => {
        if (isAdminRole(user?.role)) {
          const merged = new Map([...prev, ...msgs].map((m) => [m.id, m]));
          return [...merged.values()].sort((a, b) => new Date(a.created_date) - new Date(b.created_date));
        }
        const pending = prev.filter(m => m.id?.startsWith?.("optimistic-"));
        if (msgs.length === 0 && prev.length > 0) return prev;
        // Nothing changed since the last poll: keep the same list so the whole
        // chat doesn't re-render (and lag the attach buttons) every 5 seconds.
        const sig = (list) => list.map((m) => `${m.id}:${m.is_read ? 1 : 0}:${m.message || ""}`).join("|");
        if (pending.length === 0 && sig(prev) === sig(msgs)) return prev;
        return [...msgs, ...pending];
      });
      // Mark incoming messages as read ONLY when the tab is actually visible.
      // This ensures the sender's double ticks (✓✓) reflect that the receiver
      // genuinely saw the message — not that a background poll ran silently.
      if (user && !isAdminRole(user.role) && document.visibilityState === "visible") {
        const unread = msgs.filter(m => m.receiver_email === user.email && !m.is_read);
        if (unread.length > 0) {
          await chatApi("markRead", { messageIds: unread.map(m => m.id) });
        }
      }
    } catch (e) {
      console.error("Failed to load messages:", e);
      if (isAdminRole(user?.role)) setMessageError("Messages could not be loaded. Please try again.");
    } finally {
      setMessagesLoading(false);
    }
  };

  const loadEarlierAdminMessages = async () => {
    if (!messageCursor || loadingOlderMessages) return;
    setLoadingOlderMessages(true);
    setMessageError("");
    const container = scrollContainerRef.current;
    const previousHeight = container?.scrollHeight || 0;
    try {
      const data = await invokeFunction("adminGetChatConversations", {
        adminToken: localStorage.getItem("admin_session_token"),
        conversationId: activeConvId, cursor: messageCursor,
      });
      setMessages((prev) => [...data.messages, ...prev]);
      setMessageCursor(data.next_cursor || null);
      setHasOlderMessages(!!data.has_more);
      requestAnimationFrame(() => {
        if (container) container.scrollTop += container.scrollHeight - previousHeight;
      });
    } catch (e) {
      setMessageError("Earlier messages could not be loaded. Please try again.");
    } finally {
      setLoadingOlderMessages(false);
    }
  };

  const deleteMessage = async (msg) => {
    try {
      await chatApi("deleteMessage", { messageId: msg.id });
      setMessages((prev) => prev.filter((m) => m.id !== msg.id));
    } catch (e) {
      console.error("Failed to delete message", e);
    }
  };

  const startEditMessage = (msg) => {
    setEditingMsgId(msg.id);
    setEditText(msg.message || "");
  };

  const cancelEdit = () => {
    setEditingMsgId(null);
    setEditText("");
  };

  const saveEditMessage = async (msg) => {
    if (!editText.trim()) return;
    setSavingEdit(true);
    try {
      await chatApi("editMessage", { messageId: msg.id, message: editText.trim() });
      setMessages((prev) => prev.map((m) => m.id === msg.id ? { ...m, message: editText.trim() } : m));
      cancelEdit();
    } catch (e) {
      console.error("Failed to edit message", e);
    } finally {
      setSavingEdit(false);
    }
  };

  const selectConversation = (assignment) => {
    const cId = [assignment.patient_email, assignment.doctor_email].sort().join("_");
    navigate(`/chat/${encodeURIComponent(cId)}`);
  };

  const notifyReceiver = async (receiverEmail, preview) => {
    if (!receiverEmail) return;
    const patientEmail = isPatientRole(user.role) ? user.email : receiverEmail;
    await base44.entities.Notification.create({
      user_email: receiverEmail,
      title: `New message from ${user.display_name || user.full_name || user.email}`,
      message: preview.substring(0, 100),
      type: "info",
      related_patient_email: patientEmail,
    }).catch(() => {});
  };

  const sendMessage = async (imageUrl, audioUrl) => {
    if (!newMsg.trim() && !imageUrl && !audioUrl) return;
    if (!chatPartner || !activeConvId) return;
    setSending(true);

    try {
      const messageType = imageUrl ? (newMsg.trim() ? "text_image" : "image") : "text";
      const replyPreview = replySnippet(replyToMsg);
      // Optimistic update — show message instantly
      const optimisticId = `optimistic-${Date.now()}`;
      const optimisticMsg = {
        sender_email: user.email,
        receiver_email: chatPartner.email,
        conversation_id: activeConvId,
        message: newMsg.trim() || undefined,
        reply_to: replyPreview,
        image_url: imageUrl,
        message_type: messageType,
        id: optimisticId,
        created_date: new Date().toISOString(),
        _pending: true,
      };
      setMessages((prev) => [...prev, optimisticMsg]);
      setNewMsg("");

      const res = await chatApi("sendMessage", {
        receiverEmail: chatPartner.email,
        conversationId: activeConvId,
        message: newMsg.trim() || undefined,
        imageUrl,
        messageType,
        replyTo: replyPreview,
      });
      // Replace optimistic message with the real created record
      setMessages((prev) => prev.map((m) => m.id === optimisticId ? { ...res.message, _pending: false } : m));
      setReplyToMsg(null);
    } catch (e) {
      console.error("Failed to send message", e);
      // Remove any optimistic message since the send failed
      setMessages((prev) => prev.filter((m) => !m.id?.startsWith?.("optimistic-")));
    } finally {
      setSending(false);
    }
  };

  const handleImageUpload = (e) => sendPhoto(e.target.files?.[0]);

  const sendPhoto = async (file) => {
    if (!file) return;
    if (!chatPartner || !activeConvId) return;
    setSending(true);
    const toastId = toast.loading("Sending photo...");
    try {
      const { file_url } = await uploadChatFile(await compressImage(file));
      await sendMessage(file_url, null);
    } catch (e) {
      console.error("Failed to upload image", e);
      toast.error("Could not upload the photo. Please try again.");
    } finally {
      toast.dismiss(toastId);
      setSending(false);
    }
  };

  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!chatPartner || !activeConvId) return;
    setSending(true);
    const toastId = toast.loading("Sending file...");
    try {
      const { file_url } = await uploadChatFile(file);
      const partnerEmail = chatPartner.email;
      const res = await chatApi("sendMessage", {
        receiverEmail: partnerEmail,
        conversationId: activeConvId,
        message: file.name,
        imageUrl: file_url,
        messageType: "text",
        replyTo: replySnippet(replyToMsg),
      });
      setMessages((prev) => [...prev, res.message]);
      setReplyToMsg(null);
    } catch (e) {
      console.error("Failed to upload file", e);
      toast.error("Could not upload the file. Please try again.");
    } finally {
      toast.dismiss(toastId);
      setSending(false);
    }
  };

  const sendTemplate = async (template) => {
    setShowTemplates(false);
    if (!chatPartner || !activeConvId) return;
    setSending(true);
    const partnerEmail = chatPartner.email;
    try {
      const res = await chatApi("sendMessage", {
        receiverEmail: partnerEmail,
        conversationId: activeConvId,
        message: template.content,
        messageType: "text",
      });
      setMessages((prev) => [...prev, res.message]);
    } catch (e) {
      console.error("Failed to send template", e);
    } finally {
      setSending(false);
    }
  };

  const startRecording = async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mediaRecorder = new MediaRecorder(stream);
    mediaRecorderRef.current = mediaRecorder;
    audioChunksRef.current = [];
    mediaRecorder.ondataavailable = (e) => audioChunksRef.current.push(e.data);
    mediaRecorder.start();
    setIsRecording(true);
    setRecordingSeconds(0);
    recordingTimerRef.current = setInterval(() => setRecordingSeconds((s) => s + 1), 1000);
  };

  const stopRecording = () => {
    return new Promise((resolve) => {
      mediaRecorderRef.current.onstop = () => resolve();
      mediaRecorderRef.current.stop();
      mediaRecorderRef.current.stream.getTracks().forEach((t) => t.stop());
      clearInterval(recordingTimerRef.current);
      setIsRecording(false);
    });
  };

  const sendVoiceMessage = async () => {
    await stopRecording();
    if (!chatPartner || !activeConvId) return;
    setSending(true);
    const blob = new Blob(audioChunksRef.current, { type: "audio/webm" });
    const file = new File([blob], "voice.webm", { type: "audio/webm" });
    const partnerEmail = chatPartner.email;

    try {
      const { file_url } = await uploadChatFile(file);

      // Optimistic
      const optimisticId = `optimistic-${Date.now()}`;
      setMessages((prev) => [...prev, {
        id: optimisticId, sender_email: user.email, receiver_email: partnerEmail,
        conversation_id: activeConvId, message_type: "audio", audio_url: file_url,
        created_date: new Date().toISOString(), _pending: true,
      }]);

      const res = await chatApi("sendMessage", {
        receiverEmail: partnerEmail,
        conversationId: activeConvId,
        messageType: "audio",
        audioUrl: file_url,
      });
      setMessages((prev) => prev.map((m) => m.id === optimisticId ? { ...res.message, _pending: false } : m));
    } catch (e) {
      console.error("Failed to send voice message", e);
      toast.error("Could not send the voice message. Please try again.");
      setMessages((prev) => prev.filter((m) => !m.id?.startsWith?.("optimistic-")));
    } finally {
      setSending(false);
    }
  };

  // Only show full-page loading spinner for the conversation list when it's
  // truly empty (initial mount). When returning to an active conversation,
  // render the chat view immediately so messages don't vanish behind a spinner.
  if (loading && !activeConvId && conversations.length === 0) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="w-8 h-8 border-4 border-primary/20 border-t-primary rounded-full animate-spin" />
      </div>
    );
  }

  // Conversation list view — shown when no convId in URL
  if (!activeConvId) {
    return (
      <div className="space-y-4 pb-20 md:pb-6">
        <PullToRefreshIndicator pullDistance={pullDistance} isRefreshing={isRefreshing} />
        <h1 className="text-2xl font-heading font-bold">Messages</h1>
        <ChatLoadError message={conversationError} onRetry={initChat} />
        {conversations.length > 0 && (
          <>
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search by name, patient ID, or phone..."
                value={convSearch}
                onChange={(e) => setConvSearch(e.target.value)}
                className="pl-10"
              />
            </div>
            {(() => {
              const isInactive = (a) => {
                if (!a.latest_time) return true;
                return moment().diff(moment.utc(a.latest_time), "days") >= 2;
              };
              const inactiveCount = conversations.filter(isInactive).length;
              const isAdmin = isAdminRole(user.role);
              const showCoachFilter = isAdmin && (() => {
                const coaches = [...new Set(conversations.map((c) => c.doctor_email))].filter(Boolean);
                return coaches.length >= 2;
              })();
              return (
                <>
                  {showCoachFilter && (() => {
                    const coaches = [...new Map(
                      conversations.map((c) => [c.doctor_email, c.doctor_name || c.doctor_email])
                    )].sort((a, b) => a[1].localeCompare(b[1]));
                    return (
                      <div className="relative">
                        <select
                          value={coachFilter}
                          onChange={(e) => setCoachFilter(e.target.value)}
                          className="w-full h-11 rounded-md border border-input bg-transparent px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          <option value="">All Health Coaches ({conversations.length}: {conversations.length - inactiveCount} active, {inactiveCount} inactive)</option>
                          {coaches.map(([email, name]) => {
                            const count = conversations.filter((c) => c.doctor_email === email).length;
                            const inactive = conversations.filter((c) => c.doctor_email === email && isInactive(c)).length;
                            return (
                              <option key={email} value={email}>{name} ({count}: {count - inactive} active, {inactive} inactive)</option>
                            );
                          })}
                        </select>
                      </div>
                    );
                  })()}
                  {inactiveCount > 0 && (
                    <button
                      onClick={() => setShowInactiveOnly((v) => !v)}
                      className={`w-full h-11 rounded-md border px-3 text-sm font-medium flex items-center justify-between transition-colors ${
                        showInactiveOnly
                          ? "bg-amber-50 border-amber-300 text-amber-700"
                          : "bg-transparent border-input text-muted-foreground hover:bg-accent"
                      }`}
                    >
                      <span>{showInactiveOnly ? "Showing inactive only" : `${inactiveCount} inactive patient${inactiveCount > 1 ? "s" : ""} (2+ days)`}</span>
                      <span className="text-xs">{showInactiveOnly ? "Show all" : "Filter"}</span>
                    </button>
                  )}
                </>
              );
            })()}
          </>
        )}
        {conversations.length === 0 ? (!conversationError && (
          <div className="text-center py-12 text-muted-foreground">
            <p className="text-sm">No conversations yet.</p>
            <p className="text-xs mt-1">{isAdminRole(user?.role) ? "Patient and Health Coach conversations will appear here." : <>You'll be able to chat once assigned to a {(user?.role === "doctor" || isViewerRole(user?.role)) ? "patient" : "Health Coach"}.</>}</p>
          </div>
        )) : (
          <div className="space-y-2">
            {conversations.filter((a) => {
              if (coachFilter && a.doctor_email !== coachFilter) return false;
              const inactive = !a.latest_time || moment().diff(moment.utc(a.latest_time), "days") >= 2;
              if (showInactiveOnly && !inactive) return false;
              if (!convSearch.trim()) return true;
              const q = convSearch.toLowerCase();
              const name = (isAdminRole(user.role) ? `${a.patient_name} ${a.doctor_name}` : !isPatientRole(user.role) ? a.patient_name : a.doctor_name || "").toLowerCase();
              const pid = (a.patient_id || "").toLowerCase();
              const email = (a.patient_email || "").toLowerCase();
              return name.includes(q) || pid.includes(q) || email.includes(q);
            }).map((a) => {
              const cId = [a.patient_email, a.doctor_email].sort().join("_");
              const unread = unreadMap[cId] || 0;
              const doctorSide = !isPatientRole(user.role);
              return (
              <button
                key={a.id}
                onClick={() => selectConversation(a)}
                className="w-full bg-card rounded-xl border border-border p-4 flex items-center gap-3 hover:border-primary/30 transition-colors text-left"
              >
                <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center text-primary font-semibold">
                  {(doctorSide ? a.patient_name : a.doctor_name || "?")[0]?.toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-sm truncate">
                    {isAdminRole(user.role) ? `${a.patient_name} ↔ ${a.doctor_name}` : doctorSide ? a.patient_name : a.doctor_name || "Doctor"}
                  </p>
                  {(isAdminRole(user.role) || !isPatientRole(user.role)) && a.patient_id && (
                    <p className="text-xs text-primary font-medium">ID: {a.patient_id}</p>
                  )}
                  <p className="text-xs text-muted-foreground truncate">
                    {isAdminRole(user.role) ? (a.latest_message || "No messages yet") : doctorSide ? (a.latest_message || "Tap to open chat") : "Your Health Coach"}
                  </p>
                </div>
                <div className="flex flex-col items-end gap-1">
                  {(!a.latest_time || moment().diff(moment.utc(a.latest_time), "days") >= 2) && (
                    <span className="text-xs font-medium text-amber-600 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-full whitespace-nowrap">
                      Inactive {a.latest_time ? moment.utc(a.latest_time).fromNow() : "never"}
                    </span>
                  )}
                  {unread > 0 ? (
                    <span className="h-5 min-w-5 px-1.5 rounded-full bg-primary text-primary-foreground text-xs font-semibold flex items-center justify-center">
                      {unread}
                    </span>
                  ) : (doctorSide && a.latest_time ? (
                    <span className="text-xs text-muted-foreground">{moment.utc(a.latest_time).tz("Asia/Kolkata").format("h:mm A")}</span>
                  ) : null)}
                </div>
              </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-[calc(100vh-8rem-var(--safe-bottom))] md:h-[calc(100vh-5rem-var(--safe-bottom))] pb-16 md:pb-0">
      {/* Chat Header */}
      <div className="flex items-center gap-3 pb-4 border-b border-border">
        {conversations.length > 1 && (
          <Button variant="ghost" size="icon" aria-label="Go back" onClick={() => navigate("/chat")}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
        )}
        <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center text-primary font-semibold">
          {chatPartner?.name?.[0]?.toUpperCase() || "?"}
        </div>
        <div className="flex-1 min-w-0">
        <p className="font-medium text-sm truncate">{chatPartner?.name || "Chat"}</p>
        <p className="text-xs text-muted-foreground">
         {isAdminRole(user.role) ? "Admin (read-only)" : isViewerRole(user.role) ? "Doctor" : !isPatientRole(user.role) ? "Patient" : "Your Health Coach"}
        </p>
        {chatPartner?.patientId && (
          <p className="text-xs text-primary font-medium">ID: {chatPartner.patientId}</p>
        )}
        </div>
        {!isPatientRole(user?.role) && (partnerPhone ? (
          <a href={`tel:${partnerPhone}`}>
            <Button size="sm" variant="outline" className="gap-1">
              <Phone className="h-3 w-3" /> Call
            </Button>
          </a>
        ) : (
          <Button size="sm" variant="outline" disabled className="gap-1 opacity-50">
            <Phone className="h-3 w-3" /> No Phone
          </Button>
        ))}
      </div>

      {/* Messages */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto py-4 space-y-3 chat-messages-scroll">
        <ChatLoadError message={messageError} onRetry={() => hasOlderMessages ? loadEarlierAdminMessages() : loadMessages()} />
        {isAdminRole(user?.role) && <AdminChatHistoryButton hasMore={hasOlderMessages} loading={loadingOlderMessages} onLoad={loadEarlierAdminMessages} />}
        {messages.length === 0 && !messagesLoading && !messageError && (
          <div className="text-center py-12 text-muted-foreground text-sm">
            {isAdminRole(user?.role) ? "No messages in this conversation yet." : "Start the conversation by sending a message."}
          </div>
        )}
        {messages.length === 0 && messagesLoading && (
          <div className="flex items-center justify-center py-12">
            <div className="w-6 h-6 border-3 border-primary/20 border-t-primary rounded-full animate-spin" />
          </div>
        )}
        {messages.map((msg, idx) => {
          const isMe = msg.sender_email === user.email;
          const adminSender = isAdminRole(user.role) ? (msg.sender_email === chatPartner?.patientEmail ? chatPartner.patientName : chatPartner?.doctorName) : null;
          const prevMsg = messages[idx - 1];
          const showDateSep = !prevMsg || !moment.utc(prevMsg.created_date).tz("Asia/Kolkata").isSame(moment.utc(msg.created_date).tz("Asia/Kolkata"), "day");
          const dateLabel = (() => {
            const m = moment.utc(msg.created_date).tz("Asia/Kolkata");
            if (m.isSame(moment.tz("Asia/Kolkata").startOf("day"), "day")) return "Today";
            if (m.isSame(moment.tz("Asia/Kolkata").subtract(1, "day").startOf("day"), "day")) return "Yesterday";
            return m.format("MMM D, YYYY");
          })();
          return (
            <div key={msg.id}>
            {showDateSep && (
              <div className="flex items-center justify-center my-3">
                <span className="text-xs font-medium text-muted-foreground bg-muted px-3 py-1 rounded-full">{dateLabel}</span>
              </div>
            )}
            <motion.div
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              className={`flex ${isMe ? "justify-end" : "justify-start"}`}
            >
              {adminSender && (
                <span className="text-xs font-medium text-muted-foreground mr-2 self-center">{adminSender}</span>
              )}
              <div className={`max-w-[80%] ${isMe ? "order-1" : ""} group/msg`}>
                <div
                  onClick={() => { if (!msg._pending) setActionsMsgId((prev) => (prev === msg.id ? null : msg.id)); }}
                  className={`relative rounded-2xl px-4 py-2.5 ${
                    isMe
                      ? "bg-primary text-primary-foreground rounded-br-sm"
                      : "bg-card border border-border rounded-bl-sm"
                  }`}
                >
                  {msg.reply_to && (
                    <div className={`mb-1.5 px-2.5 py-1 rounded-lg border-l-2 text-xs ${isMe ? "bg-white/20 border-white/60" : "bg-muted/60 border-primary"}`}>
                      <p className="opacity-80 truncate">{msg.reply_to}</p>
                    </div>
                  )}
                  {msg.audio_url && (
                    <audio controls src={msg.audio_url} className="max-w-full h-8" />
                  )}
                  {msg.image_url && (
                    /\.(jpg|jpeg|png|gif|webp|heic)$/i.test(msg.image_url) ? (
                      <div className="relative group mb-2">
                        <img src={msg.image_url} alt="Shared" className="rounded-lg max-w-full max-h-48 object-cover" />
                        <a
                          href={msg.image_url}
                          download
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label="Download image"
                          className="absolute top-1.5 right-1.5 h-8 w-8 rounded-full bg-black/50 hover:bg-black/70 text-white flex items-center justify-center backdrop-blur-sm transition-colors"
                        >
                          <Download className="h-4 w-4" />
                        </a>
                      </div>
                    ) : (
                      <a
                        href={msg.image_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        download
                        className="flex items-center gap-2 px-3 py-2 bg-white/20 rounded-lg text-sm underline mb-2"
                      >
                        <FileText className="h-4 w-4 flex-shrink-0" />
                        {msg.message || "Download file"}
                      </a>
                    )
                  )}
                  {editingMsgId === msg.id ? (
                    <div className="flex flex-col gap-2 min-w-[180px]">
                      <textarea
                        value={editText}
                        onChange={(e) => setEditText(e.target.value)}
                        className="w-full rounded-lg bg-black/10 border border-white/20 px-2 py-1 text-sm text-primary-foreground resize-none focus:outline-none"
                        rows={2}
                        autoFocus
                      />
                      <div className="flex items-center justify-end gap-1">
                        <button
                          onClick={cancelEdit}
                          className="text-xs px-2 py-1 rounded-md bg-white/10 hover:bg-white/20 text-primary-foreground"
                        >
                          Cancel
                        </button>
                        <button
                          onClick={() => saveEditMessage(msg)}
                          disabled={savingEdit || !editText.trim()}
                          className="text-xs px-2 py-1 rounded-md bg-white/20 hover:bg-white/30 text-primary-foreground font-medium disabled:opacity-50"
                        >
                          {savingEdit ? "Saving..." : "Save"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {msg.message && <p className="text-sm">{msg.message}</p>}
                      {isMe && !msg._pending && msg.message_type === "text" && (
                        <div className={`absolute -top-2 -right-2 flex gap-1 transition-opacity group-hover/msg:opacity-100 ${actionsMsgId === msg.id ? "opacity-100" : "opacity-0"}`}>
                          <button
                            onClick={() => { setReplyToMsg(msg); setActionsMsgId(null); }}
                            aria-label="Reply to message"
                            className="h-6 w-6 rounded-full bg-card border border-border text-foreground flex items-center justify-center shadow-md hover:bg-accent"
                          >
                            <Reply className="h-3 w-3" />
                          </button>
                          <button
                            onClick={() => startEditMessage(msg)}
                            aria-label="Edit message"
                            className="h-6 w-6 rounded-full bg-card border border-border text-foreground flex items-center justify-center shadow-md hover:bg-accent"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                          <button
                            onClick={() => deleteMessage(msg)}
                            aria-label="Delete message"
                            className="h-6 w-6 rounded-full bg-destructive text-destructive-foreground flex items-center justify-center shadow-md"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                      {isMe && !msg._pending && msg.message_type !== "text" && (
                        <div className={`absolute -top-2 -right-2 flex gap-1 transition-opacity group-hover/msg:opacity-100 ${actionsMsgId === msg.id ? "opacity-100" : "opacity-0"}`}>
                          <button
                            onClick={() => { setReplyToMsg(msg); setActionsMsgId(null); }}
                            aria-label="Reply to message"
                            className="h-6 w-6 rounded-full bg-card border border-border text-foreground flex items-center justify-center shadow-md hover:bg-accent"
                          >
                            <Reply className="h-3 w-3" />
                          </button>
                          <button
                            onClick={() => deleteMessage(msg)}
                            aria-label="Delete message"
                            className="h-6 w-6 rounded-full bg-destructive text-destructive-foreground flex items-center justify-center shadow-md"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                      {!isMe && !msg._pending && (
                        <button
                          onClick={() => { setReplyToMsg(msg); setActionsMsgId(null); }}
                          aria-label="Reply to message"
                          className={`absolute -top-2 -left-2 h-6 w-6 rounded-full bg-card border border-border text-foreground flex items-center justify-center transition-opacity shadow-md hover:bg-accent group-hover/msg:opacity-100 ${actionsMsgId === msg.id ? "opacity-100" : "opacity-0"}`}
                        >
                          <Reply className="h-3 w-3" />
                        </button>
                      )}
                    </>
                  )}
                  </div>
                <p className={`text-xs text-muted-foreground mt-1 flex items-center gap-1 ${isMe ? "justify-end" : ""}`}>
                  {moment.utc(msg.created_date).tz("Asia/Kolkata").format("h:mm A")}
                  {isMe && !msg._pending && (
                    msg.is_read
                      ? <CheckCheck className="h-3 w-3 text-primary" />
                      : <Check className="h-3 w-3" />
                  )}
                </p>
              </div>
            </motion.div>
            </div>
          );
        })}
        <div ref={messagesEnd} />
      </div>

      {/* Reply preview — shown when replying to a message */}
      {replyToMsg && !isAdminRole(user.role) && (
        <div className="flex items-center gap-2 px-3 py-2 bg-muted rounded-t-lg border-l-2 border-primary">
          <Reply className="h-3.5 w-3.5 text-primary flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-xs text-muted-foreground">Replying to message</p>
            <p className="text-xs truncate">{replySnippet(replyToMsg)}</p>
          </div>
          <button onClick={() => setReplyToMsg(null)} aria-label="Cancel reply" className="h-6 w-6 rounded-full hover:bg-accent flex items-center justify-center flex-shrink-0">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {/* Input — hidden for admin and doctors (read-only) */}
      {isViewerRole(user.role) && (
        <p className="text-xs text-muted-foreground text-center pt-3 border-t border-border">
          Read-only view — only the Health Coach can reply.
        </p>
      )}
      {!isAdminRole(user.role) && !isViewerRole(user.role) && (
      <div className="relative flex flex-wrap items-center gap-2 pt-3 border-t border-border">
        {showTemplates && templates.length > 0 && (
          <div className="absolute bottom-16 left-0 right-0 bg-card border border-border rounded-xl shadow-lg p-3 max-h-52 overflow-y-auto z-10">
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs font-semibold text-muted-foreground">Templates</p>
              <Button variant="ghost" size="icon" aria-label="Close templates" className="h-5 w-5" onClick={() => setShowTemplates(false)}><X className="h-3 w-3" /></Button>
            </div>
            {templates.map((t) => (
              <button key={t.id} onClick={() => sendTemplate(t)}
                className="w-full text-left px-3 py-2 rounded-lg hover:bg-muted text-sm mb-1 border border-transparent hover:border-border transition-colors">
                <p className="font-medium text-xs">{t.name}</p>
                <p className="text-muted-foreground text-xs truncate mt-0.5">{t.content}</p>
              </button>
            ))}
          </div>
        )}
        {!isRecording ? (
          <>
            {hasCamera && !useWebcam
              ? <ChatAttachButton label="Take photo" icon={Camera} accept="image/*" capture="environment" disabled={sending} onChange={handleImageUpload} />
              : <ChatWebcamButton disabled={sending} onCapture={sendPhoto} />}
            <ChatAttachButton label="Choose from gallery" icon={ImagePlus} accept="image/*" disabled={sending} onChange={handleImageUpload} />
            <ChatAttachButton label="Attach file" icon={Paperclip} accept=".pdf,.doc,.docx,.xls,.xlsx,.txt,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document" disabled={sending} onChange={handleFileUpload} />
            {(user?.role === 'doctor' || isViewerRole(user?.role)) && (
              <Button variant="ghost" size="icon" aria-label="Message templates" onClick={() => setShowTemplates((v) => !v)} disabled={sending} className="shrink-0 min-h-[44px] min-w-[44px] hidden sm:flex">
                <LayoutTemplate className="h-5 w-5" />
              </Button>
            )}
            <Input
              value={newMsg}
              onChange={(e) => setNewMsg(e.target.value)}
              placeholder="Type a message..."
              className="flex-1 min-w-[120px]"
              onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && sendMessage(null, null)}
            />
            <Button size="icon" variant="ghost" aria-label="Record voice message" onClick={startRecording} disabled={sending} className="shrink-0 min-h-[44px] min-w-[44px]">
              <Mic className="h-5 w-5" />
            </Button>
            <Button size="icon" aria-label="Send message" onClick={() => sendMessage(null, null)} disabled={sending || !newMsg.trim() || !chatPartner} className="shrink-0 min-h-[44px] min-w-[44px]">
              <Send className="h-4 w-4" />
            </Button>
          </>
        ) : (
          <>
            <div className="flex-1 flex items-center gap-3 px-3 py-2 bg-red-50 rounded-lg border border-red-200">
              <span className="h-2 w-2 rounded-full bg-red-500 animate-pulse" />
              <span className="text-sm text-red-600 font-medium">Recording... {recordingSeconds}s</span>
            </div>
            <Button size="icon" variant="destructive" aria-label="Stop recording" onClick={sendVoiceMessage} disabled={sending}>
              <Square className="h-4 w-4" />
            </Button>
          </>
        )}
        </div>
        )}
        </div>
        );
        }