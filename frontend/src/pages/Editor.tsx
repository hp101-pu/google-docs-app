import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import Highlight from '@tiptap/extension-highlight';
import Underline from '@tiptap/extension-underline';
import TextAlign from '@tiptap/extension-text-align';
import { TextStyle } from '@tiptap/extension-text-style';
import { Color } from '@tiptap/extension-color';
import Collaboration from '@tiptap/extension-collaboration';
import * as Y from 'yjs';
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
} from 'y-protocols/awareness';
import { api } from '../lib/api';
import { useAuth } from '../hooks/useAuth';
import { decodeYjsUpdate, encodeYjsUpdate } from '../lib/yjsSync';
import { connectCollabTransport, type CollabTransport } from '../lib/collabTransport';
import { CollaborationCursor } from '../lib/collaborationCursor';
import Toolbar from '../components/Toolbar';
import ApprovalPopup from '../components/ApprovalPopup';
import {
  ArrowLeft, Users, Wifi, WifiOff, Share2, Eye, Copy, Check,
} from 'lucide-react';
import './Editor.css';

export default function Editor() {
  const { editKey } = useParams<{ editKey: string }>();
  const navigate = useNavigate();
  const { user, loading, login } = useAuth();
  // Set while the server is holding this user out of the document
  const [access, setAccess] = useState<'pending' | 'denied' | 'full' | null>(null);
  const [docTitle, setDocTitle] = useState('Untitled Document');
  const [docId, setDocId] = useState('');
  const [viewKey, setViewKey] = useState('');
  const [connected, setConnected] = useState(false);
  const [editorCount, setEditorCount] = useState(1);
  const [showShare, setShowShare] = useState(false);
  const [copied, setCopied] = useState('');
  const [approvalRequests, setApprovalRequests] = useState<
    { user_id: string; moniker: string }[]
  >([]);
  const ydoc = useMemo(() => new Y.Doc(), [editKey]);
  const awareness = useMemo(() => new Awareness(ydoc), [ydoc]);
  const transportRef = useRef<CollabTransport | null>(null);

  useEffect(() => {
    // The server rejects signed-out editors, so don't connect without a user
    if (!editKey || !user) return;
    sessionStorage.removeItem('returnTo');

    // Fetch doc metadata
    api.getDocByEditKey(editKey).then(doc => {
      setDocTitle(doc.title);
      setDocId(doc.id);
      setViewKey(doc.view_key);
    }).catch(() => {
      navigate('/dashboard', { replace: true });
    });

    let canPublish = false;
    let cancelled = false;
    let transport: CollabTransport | null = null;

    const sendAwarenessUpdate = (clientIds: number[]) => {
      if (!transport || clientIds.length === 0) return;
      transport.sendAwareness(
        encodeYjsUpdate(encodeAwarenessUpdate(awareness, clientIds)),
      );
    };

    const handleYjsUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote') return;
      if (!canPublish || !transport) return;
      // Send incremental Yjs deltas (not full-state overrides)
      transport.sendSync(encodeYjsUpdate(update));
    };

    const handleAwarenessUpdate = (
      changes: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ) => {
      if (origin === 'remote') return;
      sendAwarenessUpdate([...changes.added, ...changes.updated, ...changes.removed]);
    };

    const updateEditorCount = () => {
      setEditorCount(awareness.getStates().size);
    };

    ydoc.on('update', handleYjsUpdate);
    awareness.on('update', handleAwarenessUpdate);
    awareness.on('change', updateEditorCount);

    void connectCollabTransport(
      api.getWsUrl(editKey),
      api.getWtUrl(editKey),
      {
        onOpen: () => {
          if (!cancelled) setConnected(true);
        },
        onClose: () => {
          if (!cancelled) setConnected(false);
        },
        onMessage: (msg) => {
          if (msg.type === 'pending_approval') {
            setAccess('pending');
          } else if (msg.type === 'approval_denied') {
            setAccess('denied');
          } else if (msg.type === 'room_full') {
            setAccess('full');
          } else if (msg.type === 'approval_request') {
            setApprovalRequests(prev => [...prev, {
              user_id: String(msg.user_id),
              moniker: String(msg.moniker),
            }]);
          } else if (msg.type === 'connected') {
            setConnected(true);
            awareness.setLocalStateField('user', {
              name: msg.moniker,
              color: msg.color,
              colorLight: `${msg.color}40`,
            });
          } else if (msg.type === 'approved') {
            setAccess(null);
            setConnected(true);
          } else if ((msg.type === 'sync_state' || msg.type === 'sync_update') && msg.data) {
            Y.applyUpdate(ydoc, decodeYjsUpdate(msg.data), 'remote');
          } else if (msg.type === 'awareness' && msg.data) {
            applyAwarenessUpdate(awareness, decodeYjsUpdate(msg.data), 'remote');
          } else if (msg.type === 'awareness_request') {
            sendAwarenessUpdate([awareness.clientID]);
          } else if (msg.type === 'sync_ready') {
            canPublish = true;
          }
        },
      },
    ).then((t) => {
      if (cancelled) {
        t.close();
        return;
      }
      transport = t;
      transportRef.current = t;
    });

    return () => {
      cancelled = true;
      awareness.setLocalState(null);
      awareness.off('change', updateEditorCount);
      awareness.off('update', handleAwarenessUpdate);
      ydoc.off('update', handleYjsUpdate);
      transport?.close();
      transportRef.current?.close();
      transportRef.current = null;
    };
  }, [awareness, editKey, navigate, user, ydoc]);

  useEffect(() => {
    return () => {
      awareness.destroy();
      ydoc.destroy();
    };
  }, [awareness, ydoc]);

  const editor = useEditor({
    extensions: [
      StarterKit, // History is not bundled in v3; Yjs handles undo/redo
      Placeholder.configure({
        placeholder: 'Start typing your document…',
      }),
      Highlight.configure({ multicolor: true }),
      Underline,
      TextStyle,
      Color,
      TextAlign.configure({
        types: ['heading', 'paragraph'],
      }),
      Collaboration.configure({ document: ydoc }),
      CollaborationCursor.configure({ awareness }),
    ],
    editorProps: {
      attributes: {
        class: 'tiptap',
      },
    },
  }, [awareness, ydoc]);

  const handleTitleChange = useCallback(async (newTitle: string) => {
    setDocTitle(newTitle);
    if (docId) {
      try {
        await api.updateTitle(docId, newTitle);
      } catch { /* silent fail */ }
    }
  }, [docId]);

  const handleApprove = useCallback((userId: string) => {
    transportRef.current?.sendJson({
      type: 'approve_editor',
      user_id: userId,
    });
    setApprovalRequests(prev => prev.filter(r => r.user_id !== userId));
  }, []);

  const handleDeny = useCallback((userId: string) => {
    transportRef.current?.sendJson({
      type: 'deny_editor',
      user_id: userId,
    });
    setApprovalRequests(prev => prev.filter(r => r.user_id !== userId));
  }, []);

  const copyLink = (type: 'edit' | 'view') => {
    const url = type === 'edit'
      ? `${window.location.origin}/edit/${editKey}`
      : `${window.location.origin}/view/${viewKey}`;
    navigator.clipboard.writeText(url);
    setCopied(type);
    setTimeout(() => setCopied(''), 2000);
  };

  if (loading) {
    return <Notice><div className="spinner" /></Notice>;
  }

  if (!user) {
    return (
      <Notice>
        <h2>Sign in to edit this document</h2>
        <button
          className="btn btn-primary"
          onClick={() => {
            sessionStorage.setItem('returnTo', `/edit/${editKey}`);
            login();
          }}
        >
          Continue with Google
        </button>
      </Notice>
    );
  }

  if (access) {
    return (
      <Notice>
        <h2>
          {access === 'pending' && 'Waiting for the owner to approve you'}
          {access === 'denied' && 'You were not given access'}
          {access === 'full' && 'This document is full'}
        </h2>
        {access === 'pending' && <p>The owner needs to have the document open.</p>}
        <button className="btn btn-secondary" onClick={() => navigate('/dashboard')}>
          Back to dashboard
        </button>
      </Notice>
    );
  }

  return (
    <div className="editor-page">
      {/* Editor Header */}
      <header className="editor-header glass">
        <div className="editor-header-left">
          <button
            className="btn-icon"
            onClick={() => navigate('/dashboard')}
            title="Back to dashboard"
          >
            <ArrowLeft size={18} />
          </button>
          <input
            className="editor-title-input"
            value={docTitle}
            onChange={(e) => handleTitleChange(e.target.value)}
            placeholder="Untitled Document"
            id="doc-title-input"
          />
        </div>

        <div className="editor-header-right">
          <div className={`editor-status ${connected ? 'connected' : 'disconnected'}`}>
            {connected ? <Wifi size={14} /> : <WifiOff size={14} />}
            {connected ? 'Connected' : 'Offline'}
          </div>
          
          <div className="editor-users">
            <Users size={14} />
            <span>{editorCount}</span>
          </div>

          <div className="editor-share-wrapper">
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setShowShare(!showShare)}
              id="share-btn"
            >
              <Share2 size={14} />
              Share
            </button>

            {showShare && (
              <div className="editor-share-dropdown glass animate-scale-in">
                <h4>Share this document</h4>
                <div className="share-link-row">
                  <div className="share-link-label">
                    <Pencil size={14} /> Edit Link
                  </div>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => copyLink('edit')}
                  >
                    {copied === 'edit' ? <Check size={14} /> : <Copy size={14} />}
                    {copied === 'edit' ? 'Copied!' : 'Copy'}
                  </button>
                </div>
                <div className="share-link-row">
                  <div className="share-link-label">
                    <Eye size={14} /> View Link
                  </div>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => copyLink('view')}
                  >
                    {copied === 'view' ? <Check size={14} /> : <Copy size={14} />}
                    {copied === 'view' ? 'Copied!' : 'Copy'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Toolbar */}
      {editor && <Toolbar editor={editor} />}

      {/* Editor Canvas */}
      <div className="editor-canvas">
        <div className="editor-page-container">
          <EditorContent editor={editor} />
        </div>
      </div>

      {/* Approval Popups */}
      {approvalRequests.map(req => (
        <ApprovalPopup
          key={req.user_id}
          moniker={req.moniker}
          onApprove={() => handleApprove(req.user_id)}
          onDeny={() => handleDeny(req.user_id)}
        />
      ))}
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center',
      justifyContent: 'center', gap: 16, height: '100vh', padding: 24,
      textAlign: 'center', background: 'var(--bg-primary)',
    }}>
      {children}
    </div>
  );
}

// Small inline icon (avoids another import in JSX)
function Pencil({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      <path d="m15 5 4 4" />
    </svg>
  );
}
