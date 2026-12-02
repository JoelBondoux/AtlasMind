// @ts-nocheck
// Chat panel webview script — loaded as an external file to avoid
// template-literal escaping issues with inline <script> blocks.
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const toggleSearch = document.getElementById('toggleSearch');
  const sendPrompt = document.getElementById('sendPrompt');
  const sessionList = document.getElementById('sessionList');
  const runList = document.getElementById('runList');
  const runToggle = document.getElementById('runToggle');
  const runListContainer = document.getElementById('runListContainer');
  const runCountBadge = document.getElementById('runCount');
  const pendingApprovals = document.getElementById('pendingApprovals');
  const pendingLoopDecision = document.getElementById('pendingLoopDecision');
  const pendingGuideChoice = document.getElementById('pendingGuideChoice');
  const transcript = document.getElementById('transcript');
  const runInspector = document.getElementById('runInspector');
  const promptInput = document.getElementById('promptInput');
  const status = document.getElementById('status');
  const chatSurface = document.getElementById('chatSurface');
  const recoveryNotice = document.getElementById('recoveryNotice');
  const recoveryNoticeTitle = document.getElementById('recoveryNoticeTitle');
  const recoveryNoticeSummary = document.getElementById('recoveryNoticeSummary');
  const stopPrompt = document.getElementById('stopPrompt');
  const sendMode = document.getElementById('sendMode');
  let isSearchMode = false;
  let currentStatusText = 'Ready.';
  let currentStatusModel = undefined;

  // Anything that means "nothing is happening". The strip is hidden for these:
  // a bubble permanently announcing "Ready." is instrumentation, not news.
  var IDLE_STATUS_PATTERN = /^(ready\.?|idle\.?)$/i;

  function setStatusText(text) {
    if (!status) {
      return;
    }
    currentStatusText = typeof text === 'string' ? text : '';
    var trimmed = currentStatusText.trim();
    var idle = trimmed.length === 0 || IDLE_STATUS_PATTERN.test(trimmed);
    status.textContent = idle
      ? ''
      : (currentStatusModel ? currentStatusText + ' · ' + currentStatusModel : currentStatusText);
    status.classList.toggle('idle', idle);
  }

  function setCurrentStatusModel(model) {
    currentStatusModel = typeof model === 'string' && model.length > 0 ? model : undefined;
    setStatusText(currentStatusText);
  }

      function parseToolExecutionMessage(message) {
        if (typeof message !== 'string' || !message.startsWith('[TOOL_EXEC]')) {
          return null;
        }

        const payload = message.slice('[TOOL_EXEC]'.length);
        if (!payload.startsWith('{')) {
          return null;
        }

        // Parse the leading JSON object with brace-depth tracking because nested
        // tool payloads contain additional braces.
        let depth = 0;
        let inString = false;
        let escaping = false;
        let jsonEnd = -1;
        for (let i = 0; i < payload.length; i += 1) {
          const ch = payload[i];

          if (escaping) {
            escaping = false;
            continue;
          }
          if (ch === '\\') {
            escaping = true;
            continue;
          }
          if (ch === '"') {
            inString = !inString;
            continue;
          }
          if (inString) {
            continue;
          }

          if (ch === '{') {
            depth += 1;
          } else if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
              jsonEnd = i;
              break;
            }
          }
        }

        if (jsonEnd < 0) {
          return null;
        }

        const jsonPart = payload.slice(0, jsonEnd + 1);
        const humanReadable = payload.slice(jsonEnd + 1);
        try {
          const data = JSON.parse(jsonPart);
          return { data, humanReadable, fullMessage: message };
        } catch (e) {
          return null;
        }
      }

    function ensureSearchControls() {
      if (!document.getElementById('searchButton') && sendPrompt && sendPrompt.parentNode) {
        const btn = document.createElement('button');
        btn.id = 'searchButton';
        btn.type = 'button';
        btn.className = 'composer-search-btn hidden';
        btn.textContent = 'Search';
        btn.title = 'Search this session';
        btn.setAttribute('aria-label', 'Search this session');
        sendPrompt.parentNode.insertBefore(btn, sendPrompt.nextSibling);
      }

      const activeSearchBtn = document.getElementById('searchButton');
      if (activeSearchBtn && activeSearchBtn.parentNode) {
        if (!document.getElementById('searchPrevBtn')) {
          const prevBtn = document.createElement('button');
          prevBtn.id = 'searchPrevBtn';
          prevBtn.type = 'button';
          prevBtn.className = 'icon-btn compact-icon-btn search-nav-btn hidden';
          prevBtn.title = 'Previous result';
          prevBtn.setAttribute('aria-label', 'Previous result');
          prevBtn.innerHTML = '‹';
          activeSearchBtn.parentNode.insertBefore(prevBtn, activeSearchBtn);
        }
        if (!document.getElementById('searchNextBtn')) {
          const nextBtn = document.createElement('button');
          nextBtn.id = 'searchNextBtn';
          nextBtn.type = 'button';
          nextBtn.className = 'icon-btn compact-icon-btn search-nav-btn hidden';
          nextBtn.title = 'Next result';
          nextBtn.setAttribute('aria-label', 'Next result');
          nextBtn.innerHTML = '›';
          if (activeSearchBtn.nextSibling) {
            activeSearchBtn.parentNode.insertBefore(nextBtn, activeSearchBtn.nextSibling);
          } else {
            activeSearchBtn.parentNode.appendChild(nextBtn);
          }
        }
      }
    }

    ensureSearchControls();

    function runSessionSearch() {
      if (!promptInput || promptInput.disabled) {
        return;
      }
      const query = promptInput.value.trim();
      if (!query) {
        setStatusText('Enter text to search this session.');
        return;
      }

      lastSearchQuery = query;
      setStatusText('Searching this session…');
      currentSearchIndex = 0;
      clearSearchHighlights();
      searchResults = collectSearchMatches(query);
      renderTranscriptWithSearch();

      // The other sessions are the host's to search — the webview only holds
      // the open one. Asked for alongside the in-session search rather than
      // behind a second control, because "have I discussed this before?" is the
      // same question as "did I discuss it here?", one scope wider.
      if (query.length >= 2) {
        vscode.postMessage({ type: 'searchAllSessions', payload: { query: query } });
      }
    }

    if (toggleSearch) {
      toggleSearch.addEventListener('click', function () {
        isSearchMode = !isSearchMode;
        if (chatShell) {
          chatShell.setAttribute('data-mode', isSearchMode ? 'search' : 'chat');
        }
        if (sendPrompt) sendPrompt.classList.toggle('hidden', isSearchMode);
        if (sendMode) sendMode.classList.toggle('hidden', isSearchMode);
        ensureSearchControls();
        const activeSearchBtn = document.getElementById('searchButton');
        const prevBtn = document.getElementById('searchPrevBtn');
        const nextBtn = document.getElementById('searchNextBtn');
        if (activeSearchBtn) {
          activeSearchBtn.classList.toggle('hidden', !isSearchMode);
          activeSearchBtn.disabled = false;
          activeSearchBtn.textContent = 'Search';
        }
        if (prevBtn) {
          prevBtn.classList.toggle('hidden', !isSearchMode || searchResults.length <= 1);
        }
        if (nextBtn) {
          nextBtn.classList.toggle('hidden', !isSearchMode || searchResults.length <= 1);
        }
        toggleSearch.setAttribute('aria-pressed', isSearchMode ? 'true' : 'false');
        if (!isSearchMode) {
          searchResults = [];
          currentSearchIndex = 0;
          clearSearchHighlights();
        }
        setStatusText(isSearchMode ? 'Search mode enabled. Enter text and press Search.' : 'Ready.');
        if (promptInput) {
          promptInput.focus();
        }
      });
    }

    // Search button event
    const searchBtn = document.getElementById('searchButton');
    const searchPrevBtn = document.getElementById('searchPrevBtn');
    const searchNextBtn = document.getElementById('searchNextBtn');
    if (searchBtn) {
      searchBtn.addEventListener('click', runSessionSearch);
    }
    if (searchPrevBtn) {
      searchPrevBtn.addEventListener('click', function () {
        if (searchResults.length < 2) {
          return;
        }
        currentSearchIndex = (currentSearchIndex - 1 + searchResults.length) % searchResults.length;
        renderTranscriptWithSearch();
      });
    }
    if (searchNextBtn) {
      searchNextBtn.addEventListener('click', function () {
        if (searchResults.length < 2) {
          return;
        }
        currentSearchIndex = (currentSearchIndex + 1) % searchResults.length;
        renderTranscriptWithSearch();
      });
    }

    // Keyboard submit for search mode
    if (promptInput) {
      promptInput.addEventListener('keydown', function (event) {
        if (isSearchMode && event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          runSessionSearch();
        }
      });
    }
  const attachFiles = document.getElementById('attachFiles');
  const attachOpenFiles = document.getElementById('attachOpenFiles');
  const attachSelection = document.getElementById('attachSelection');
  const attachProblems = document.getElementById('attachProblems');
  const clearAttachments = document.getElementById('clearAttachments');
  const toggleAutopilotBtn = document.getElementById('toggleAutopilot');
  const attachmentsSection = document.getElementById('attachmentsSection');
  const openFilesSection = document.getElementById('openFilesSection');
  const attachmentList = document.getElementById('attachmentList');
  const openFileLinks = document.getElementById('openFileLinks');
  const dropHint = document.getElementById('dropHint');
  const composerShell = document.querySelector('.composer-shell');
  const clearConversation = document.getElementById('clearConversation');
  const copyTranscript = document.getElementById('copyTranscript');
  const saveTranscript = document.getElementById('saveTranscript');
  const createSession = document.getElementById('createSession');
  const panelTitle = document.getElementById('panelTitle');
  const panelSubtitle = document.getElementById('panelSubtitle');
  const runContextBanner = document.getElementById('runContextBanner');
  const brandTitle = document.getElementById('brandTitle');
  const brandSeparator = document.getElementById('brandSeparator');
  const brandProject = document.getElementById('brandProject');
  const composerHint = document.getElementById('composerHint');
  const pendingRunReviewBar = document.getElementById('pendingRunReviewBar');
  const pendingRunReviewTitle = document.getElementById('pendingRunReviewTitle');
  const pendingRunReviewSummary = document.getElementById('pendingRunReviewSummary');
  const pendingRunReviewFlyout = document.getElementById('pendingRunReviewFlyout');
  const sessionToggle = document.getElementById('sessionToggle');
  const sessionDrawer = document.getElementById('sessionDrawer');
  const sessionCountBadge = document.getElementById('sessionCount');
  const decreaseFontSize = document.getElementById('decreaseFontSize');
  const increaseFontSize = document.getElementById('increaseFontSize');
  const chatShell = document.querySelector('.chat-shell');
  const imageLightbox = document.getElementById('imageLightbox');
  const imageLightboxImage = document.getElementById('imageLightboxImage');
  const imageLightboxCaption = document.getElementById('imageLightboxCaption');
  const imageLightboxClose = document.getElementById('imageLightboxClose');
  const wideLayoutQuery = window.matchMedia('(min-width: 1000px)');
  const persistedUiState = vscode.getState() || {};
  const MIN_CHAT_FONT_SCALE = 0.70;
  const MAX_CHAT_FONT_SCALE = 1.3;
  const CHAT_FONT_SCALE_STEP = 0.05;
  const PROMPT_HISTORY_LIMIT = 50;
  const AUTO_SCROLL_BOTTOM_THRESHOLD = 80;
  let latestState = undefined;
  let isBusy = false;
  let shouldAutoScrollTranscript = true;
  let forceTranscriptScrollOnNextRender = false;
  let queuedComposerMode = undefined;
  let chatFontScale = normalizeChatFontScale(persistedUiState.chatFontScale);
  // Closed until asked for. `!== false` opened it for anybody who had never
  // touched the control, which is everybody on a first run — and in the sidebar,
  // where the chat usually lives, the drawer sits above the transcript and takes
  // room from the thing you opened chat to read. An explicit choice is still
  // remembered in both directions.
  let narrowSessionDrawerOpen = persistedUiState.narrowSessionDrawerOpen === true;
  let wideSessionRailCollapsed = Boolean(persistedUiState.wideSessionRailCollapsed);
  let runsCollapsed = persistedUiState.runsCollapsed !== false;
  let promptHistory = Array.isArray(persistedUiState.promptHistory)
    ? persistedUiState.promptHistory.filter(function (entry) {
      return typeof entry === 'string' && entry.trim().length > 0;
    }).slice(-PROMPT_HISTORY_LIMIT)
    : [];
  let promptHistoryIndex = null;
  let promptHistoryDraft = '';
  let suppressPromptHistoryReset = false;
  let composerFocusRestoreHandle = null;
  let shouldRestoreComposerFocus = false;
  let pendingRunReviewFlyoutOpen = Boolean(persistedUiState.pendingRunReviewFlyoutOpen);
  let assistantFollowupSelections = normalizeFollowupSelections(persistedUiState.assistantFollowupSelections);

  const requiredElements = {
    promptInput: promptInput,
    sendPrompt: sendPrompt,
    transcript: transcript,
    status: status,
    chatSurface: chatSurface,
  };
  const missingRequiredElements = Object.keys(requiredElements).filter(function (key) {
    return !requiredElements[key];
  });
  if (missingRequiredElements.length > 0) {
    console.error('[AtlasMind] Chat panel bootstrap failed. Missing required DOM elements:', missingRequiredElements.join(', '));
    if (document.body) {
      document.body.innerHTML = '<div style="padding:12px;color:var(--vscode-errorForeground);">AtlasMind chat panel failed to initialize. Reload the window and reopen AtlasMind Chat.</div>';
    }
    return;
  }

  function normalizeFollowupSelections(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {};
    }
    var normalized = {};
    var keys = Object.keys(value);
    for (var index = 0; index < keys.length; index += 1) {
      var key = keys[index];
      var candidate = value[key];
      if (Number.isInteger(candidate) && candidate >= 0) {
        normalized[key] = candidate;
      }
    }
    return normalized;
  }

  function normalizeChatFontScale(value) {
    var numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return 1;
    }
    return Math.min(MAX_CHAT_FONT_SCALE, Math.max(MIN_CHAT_FONT_SCALE, Math.round(numeric * 100) / 100));
  }

  function persistUiState() {
    vscode.setState({
      ...(vscode.getState() || {}),
      chatFontScale: chatFontScale,
      narrowSessionDrawerOpen: narrowSessionDrawerOpen,
      wideSessionRailCollapsed: wideSessionRailCollapsed,
      runsCollapsed: runsCollapsed,
      pendingRunReviewFlyoutOpen: pendingRunReviewFlyoutOpen,
      promptHistory: promptHistory.slice(-PROMPT_HISTORY_LIMIT),
      assistantFollowupSelections: assistantFollowupSelections,
    });
  }

  function setPendingRunReviewFlyoutOpen(nextOpen) {
    pendingRunReviewFlyoutOpen = Boolean(nextOpen);
    if (pendingRunReviewBar) {
      pendingRunReviewBar.setAttribute('aria-expanded', String(pendingRunReviewFlyoutOpen));
    }
    if (pendingRunReviewFlyout) {
      pendingRunReviewFlyout.classList.toggle('hidden', !pendingRunReviewFlyoutOpen);
    }
    persistUiState();
  }

  function updateFontSizeButtons() {
    if (decreaseFontSize) {
      decreaseFontSize.disabled = chatFontScale <= MIN_CHAT_FONT_SCALE;
    }
    if (increaseFontSize) {
      increaseFontSize.disabled = chatFontScale >= MAX_CHAT_FONT_SCALE;
    }
  }

  function applyChatFontScale() {
    if (chatShell) {
      chatShell.style.setProperty('--atlas-chat-font-scale', String(chatFontScale));
    }
    updateFontSizeButtons();
  }

  function adjustChatFontScale(direction) {
    var nextScale = normalizeChatFontScale(chatFontScale + (CHAT_FONT_SCALE_STEP * direction));
    if (nextScale === chatFontScale) {
      return;
    }
    chatFontScale = nextScale;
    applyChatFontScale();
    persistUiState();
    // persistUiState() only writes vscode.setState, which dies with the webview.
    // The host already handles 'saveFontScale' and seeds chatFontScale from
    // globalState on load — the webview just never told it, so the A-/A+ buttons
    // reset every time the panel was reopened.
    vscode.postMessage({ type: 'saveFontScale', payload: nextScale });
  }

  function isTranscriptNearBottom() {
    if (!transcript) {
      return true;
    }
    var remaining = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
    return remaining <= AUTO_SCROLL_BOTTOM_THRESHOLD;
  }

  function requestTranscriptAutoScroll() {
    shouldAutoScrollTranscript = true;
    forceTranscriptScrollOnNextRender = true;
  }

  function syncTranscriptAutoScrollPreference() {
    shouldAutoScrollTranscript = isTranscriptNearBottom();
  }

  function maybeScrollTranscriptToBottom() {
    if (!transcript) {
      return;
    }
    if (shouldAutoScrollTranscript || forceTranscriptScrollOnNextRender) {
      transcript.scrollTop = transcript.scrollHeight;
      shouldAutoScrollTranscript = true;
      forceTranscriptScrollOnNextRender = false;
    }
  }

  function applyResponsiveLayout() {
    if (sessionDrawer) {
      sessionDrawer.classList.toggle('open', narrowSessionDrawerOpen);
      sessionDrawer.setAttribute('aria-hidden', String(!narrowSessionDrawerOpen));
    }
    if (sessionToggle) {
      sessionToggle.setAttribute('aria-expanded', String(narrowSessionDrawerOpen));
    }
  }

  // Sessions drawer toggle
  if (sessionToggle) {
    sessionToggle.addEventListener('click', function () {
      narrowSessionDrawerOpen = !narrowSessionDrawerOpen;
      applyResponsiveLayout();
      persistUiState();
    });
  }

  // Standalone Runs drawer toggle
  if (runToggle) {
    runToggle.addEventListener('click', function () {
      runsCollapsed = !runsCollapsed;
      applyRunsCollapsedState();
      persistUiState();
    });
  }

  function applyRunsCollapsedState() {
    if (!runListContainer || !runToggle) { return; }
    runListContainer.classList.toggle('open', !runsCollapsed);
    runListContainer.setAttribute('aria-hidden', String(runsCollapsed));
    runToggle.setAttribute('aria-expanded', String(!runsCollapsed));
  }

  if (typeof wideLayoutQuery.addEventListener === 'function') {
    wideLayoutQuery.addEventListener('change', applyResponsiveLayout);
  } else if (typeof wideLayoutQuery.addListener === 'function') {
    wideLayoutQuery.addListener(applyResponsiveLayout);
  }
  applyResponsiveLayout();
  applyChatFontScale();

  if (imageLightboxClose) {
    imageLightboxClose.addEventListener('click', closeImageLightbox);
  }
  if (imageLightbox) {
    imageLightbox.addEventListener('click', function (event) {
      if (event.target === imageLightbox) {
        closeImageLightbox();
      }
    });
  }
  window.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && imageLightbox && !imageLightbox.classList.contains('hidden')) {
      closeImageLightbox();
    }
  });

  decreaseFontSize.addEventListener('click', function () {
    adjustChatFontScale(-1);
  });
  increaseFontSize.addEventListener('click', function () {
    adjustChatFontScale(1);
  });

  document.addEventListener('focusin', function (event) {
    shouldRestoreComposerFocus = isComposerFocusTarget(event.target);
    if (!shouldRestoreComposerFocus) {
      cancelComposerFocusRestore();
    }
  });

  window.addEventListener('blur', function () {
    shouldRestoreComposerFocus = false;
    cancelComposerFocusRestore();
  });

  /**
   * Rename in place rather than in a dialog.
   *
   * The title is a few words being corrected, usually right after reading it —
   * a modal for that is more ceremony than the change deserves, and it takes
   * the list you were comparing against off the screen.
   */
  function beginSessionRename(row, titleEl, session) {
    if (row.querySelector('.session-rename-input')) {
      return;
    }
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'session-rename-input';
    input.value = session.title;
    input.setAttribute('aria-label', 'Session name');
    input.maxLength = 120;

    var previous = titleEl.textContent;
    titleEl.textContent = '';
    titleEl.appendChild(input);
    input.focus();
    input.select();

    var settled = false;
    function finish(commit) {
      if (settled) { return; }
      settled = true;
      var next = input.value.trim();
      titleEl.textContent = previous;
      if (commit && next.length > 0 && next !== session.title) {
        vscode.postMessage({ type: 'renameSession', payload: { sessionId: session.id, title: next } });
      }
    }

    input.addEventListener('keydown', function (event) {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    });
    // Blur commits, matching how VS Code's own inline renames behave: clicking
    // away from a field you have edited means keeping the edit far more often
    // than discarding it.
    input.addEventListener('blur', function () { finish(true); });
    input.addEventListener('click', function (event) { event.stopPropagation(); });
  }

  function renderSessions(sessions, selectedSessionId, runs, selectedRunId, busySessionId) {
    var count = Array.isArray(sessions) ? sessions.length : 0;
    sessionCountBadge.textContent = String(count);
    sessionList.innerHTML = '';
    var runsBySession = new Map();
    var standaloneRuns = [];
    if (Array.isArray(runs)) {
      for (var runIndex = 0; runIndex < runs.length; runIndex += 1) {
        var run = runs[runIndex];
        if (run && typeof run.chatSessionId === 'string' && run.chatSessionId.length > 0) {
          var existingRuns = runsBySession.get(run.chatSessionId) || [];
          existingRuns.push(run);
          runsBySession.set(run.chatSessionId, existingRuns);
        } else if (run) {
          standaloneRuns.push(run);
        }
      }
    }

    if (!Array.isArray(sessions) || sessions.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No chat sessions yet. Create one to start working.';
      sessionList.appendChild(empty);
      return standaloneRuns;
    }

    for (const session of sessions) {
      const group = document.createElement('div');
      group.className = 'session-group';
      const button = document.createElement('button');
      button.className = 'session-item' + (session.id === selectedSessionId ? ' active' : '');
      button.dataset.sessionId = session.id;

      const title = document.createElement('div');
      title.className = 'session-item-title';
      title.textContent = session.title;

      if (session.id === busySessionId) {
        button.classList.add('session-item-running');
        var busyLogo = document.createElement('span');
        busyLogo.className = 'session-item-busy-logo';
        busyLogo.setAttribute('aria-label', 'Agent active');
        busyLogo.title = 'Agent active in this session';
        busyLogo.innerHTML = [
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
          '<circle class="atlas-outline" cx="12" cy="12" r="10"/>',
          '<g class="atlas-axis">',
          '<path d="M12 2 C7 7, 7 17, 12 22"/>',
          '<path d="M12 2 C17 7, 17 17, 12 22"/>',
          '<line x1="2" y1="12" x2="22" y2="12"/>',
          '</g>',
          '</svg>',
        ].join('');
        title.appendChild(busyLogo);
      }

      const meta = document.createElement('div');
      meta.className = 'session-meta';
      meta.textContent = session.turnCount + ' turn' + (session.turnCount === 1 ? '' : 's');

      const preview = document.createElement('div');
      preview.className = 'session-item-preview';
      preview.textContent = session.preview;

      const actions = document.createElement('div');
      actions.className = 'session-item-actions';
      const importCtx = createSessionActionButton('Import session context into current chat', [
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
        '<circle cx="5" cy="8" r="2.5"/>',
        '<circle cx="11" cy="4" r="2.5"/>',
        '<circle cx="11" cy="12" r="2.5"/>',
        '<path d="M7.5 7l1.5-1.5"/>',
        '<path d="M7.5 9l1.5 1.5"/>',
        '</svg>',
      ].join(''));
      importCtx.addEventListener('click', function (event) {
        event.stopPropagation();
        vscode.postMessage({ type: 'importSessionContext', payload: session.id });
      });

      const archive = createSessionActionButton('Archive session', [
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
        '<path d="M2.5 3.5h11"/>',
        '<path d="M4 5.5h8v6h-8z"/>',
        '<path d="M6 8h4"/>',
        '</svg>',
      ].join(''));
      archive.addEventListener('click', function (event) {
        event.stopPropagation();
        vscode.postMessage({ type: 'archiveSession', payload: session.id });
      });

      const remove = createSessionActionButton('Delete session', [
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
        '<path d="M3.5 4.5h9"/>',
        '<path d="M6 4.5v-1h4v1"/>',
        '<path d="M5 6v5"/>',
        '<path d="M8 6v5"/>',
        '<path d="M11 6v5"/>',
        '<path d="M4.5 4.5l.5 8h6l.5-8"/>',
        '</svg>',
      ].join(''));
      remove.addEventListener('click', function (event) {
        event.stopPropagation();
        vscode.postMessage({ type: 'deleteSession', payload: session.id });
      });
      // Rename before the destructive pair, and separated from them: a
      // mis-click here should cost a dialog, not a transcript.
      const rename = createSessionActionButton('Rename session', [
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
        '<path d="M11.5 2.5l2 2L6 12l-2.5.5L4 10z"/>',
        '</svg>',
      ].join(''));
      rename.addEventListener('click', function (event) {
        event.stopPropagation();
        beginSessionRename(button, title, session);
      });

      actions.appendChild(rename);
      actions.appendChild(importCtx);
      actions.appendChild(archive);
      actions.appendChild(remove);

      button.appendChild(title);
      button.appendChild(meta);
      button.appendChild(preview);
      button.appendChild(actions);
      button.addEventListener('click', function () {
        vscode.postMessage({ type: 'selectSession', payload: session.id });
      });

      group.appendChild(button);

      var sessionRuns = runsBySession.get(session.id) || [];
      if (sessionRuns.length > 0) {
        var childList = document.createElement('div');
        childList.className = 'session-child-list';
        for (var childIndex = 0; childIndex < sessionRuns.length; childIndex += 1) {
          childList.appendChild(renderRunChildItem(sessionRuns[childIndex], selectedRunId));
        }
        group.appendChild(childList);
      }

      sessionList.appendChild(group);
    }

    return standaloneRuns;
  }

  function createSessionActionButton(label, iconMarkup) {
    var button = document.createElement('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = iconMarkup;
    return button;
  }

  function describeRun(run) {
    if (run.awaitingBatchApproval) {
      return 'Awaiting approval';
    }
    if (run.paused) {
      return 'Paused';
    }
    return run.status;
  }

  function describeRunReview(run) {
    if (run.pendingReviewCount > 0) {
      return run.pendingReviewCount + ' pending';
    }
    if (run.dismissedReviewCount > 0 && run.acceptedReviewCount === 0) {
      return 'Dismissed';
    }
    if (run.acceptedReviewCount > 0 && run.dismissedReviewCount === 0) {
      return 'Approved';
    }
    if (run.acceptedReviewCount > 0 || run.dismissedReviewCount > 0) {
      return run.acceptedReviewCount + ' approved • ' + run.dismissedReviewCount + ' dismissed';
    }
    return describeRun(run);
  }

  function renderRunChildItem(run, selectedRunId) {
    var button = document.createElement('button');
    button.className = 'session-child-item' + (run.id === selectedRunId ? ' active' : '');
    button.dataset.runId = run.id;

    var title = document.createElement('div');
    title.className = 'session-child-title';
    title.textContent = run.shortTitle || 'Review autonomous run';

    var meta = document.createElement('div');
    meta.className = 'session-meta';
    meta.textContent = describeRunReview(run) + ' • ' + describeRun(run);

    button.appendChild(title);
    button.appendChild(meta);
    button.addEventListener('click', function () {
      vscode.postMessage({ type: 'openProjectRun', payload: run.id });
    });
    return button;
  }

  function renderRuns(runs, selectedRunId) {
    runList.innerHTML = '';
    var hasRuns = Array.isArray(runs) && runs.length > 0;

    // The runs nav icon is a permanent peer of the sessions icon, so it stays
    // visible and clickable even with no standalone runs — the dropdown then
    // shows an empty state rather than silently doing nothing.
    if (runListContainer) {
      runListContainer.classList.remove('hidden');
    }

    // The badge counts only in-progress runs.
    var activeCount = hasRuns ? runs.filter(function (r) { return r.status === 'running'; }).length : 0;
    if (runCountBadge) {
      runCountBadge.textContent = String(activeCount);
      runCountBadge.classList.toggle('hidden', activeCount === 0);
    }

    applyRunsCollapsedState();

    if (!hasRuns) {
      var emptyRuns = document.createElement('div');
      emptyRuns.className = 'empty-state';
      emptyRuns.textContent = 'No standalone runs yet.';
      runList.appendChild(emptyRuns);
      return;
    }

    for (const run of runs) {
      const button = document.createElement('button');
      button.className = 'session-item' + (run.id === selectedRunId ? ' active' : '');
      button.dataset.runId = run.id;

      const title = document.createElement('div');
      title.className = 'session-item-title';
      title.textContent = run.shortTitle || run.goal;

      const meta = document.createElement('div');
      meta.className = 'session-meta';
      meta.textContent = describeRunReview(run) + ' \u2022 ' + run.completedSubtaskCount + '/' + run.totalSubtaskCount;

      button.appendChild(title);
      button.appendChild(meta);
      button.addEventListener('click', function () {
        vscode.postMessage({ type: 'openProjectRun', payload: run.id });
      });
      runList.appendChild(button);
    }
  }

  /**
   * The only image sources an attachment preview may carry.
   *
   * `previewUri` reaches this script as a string on a host message, and every
   * legitimate value is one of three things: a `data:image/…` preview the host
   * inlined, an `https:` URL from `asWebviewUri`, or the older
   * `vscode-(webview-)resource:` form of the same. Assigning the string straight
   * to `img.src` trusts whatever arrives instead, which is the one place in this
   * file where a scheme like `javascript:` would be handed to the DOM rather
   * than to `textContent`.
   *
   * An unrecognised value yields no image rather than a broken one: the chip
   * still renders with its label, so the attachment is still visible and still
   * removable. Validated here, at the point of use, because the same string
   * reaches three sinks and a check at only one of them is a check that a later
   * caller walks past.
   */
  const SAFE_IMAGE_SCHEMES = ['https:', 'vscode-resource:', 'vscode-webview-resource:'];

  function safeImageSrc(value) {
    if (typeof value !== 'string' || value.length === 0) {
      return '';
    }
    if (/^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|svg\+xml);base64,[A-Za-z0-9+/=\s]*$/i.test(value)) {
      return value;
    }
    try {
      // Resolved against the document so a relative path stays relative, and
      // parsed rather than string-matched: 'https:' anywhere in a
      // 'javascript:' URL would satisfy a substring test.
      const parsed = new URL(value, window.location.href);
      return SAFE_IMAGE_SCHEMES.includes(parsed.protocol) ? value : '';
    } catch (error) {
      return '';
    }
  }

  function renderAttachments(attachments) {
    var hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    attachmentsSection.classList.toggle('hidden', !hasAttachments);
    attachmentList.innerHTML = '';
    if (!hasAttachments) {
      return;
    }

    for (const attachment of attachments) {
      const chip = document.createElement('div');
      chip.className = 'chip attachment-chip';

      const chipPreviewSrc = attachment.kind === 'image' ? safeImageSrc(attachment.previewUri) : '';
      if (chipPreviewSrc) {
        const previewButton = document.createElement('button');
        previewButton.type = 'button';
        previewButton.className = 'attachment-preview-btn';
        previewButton.title = 'Open image preview';
        previewButton.addEventListener('click', function () {
          openImageLightbox(chipPreviewSrc, attachment.label);
        });

        const image = document.createElement('img');
        image.className = 'attachment-thumb';
        image.src = chipPreviewSrc;
        image.alt = attachment.label || 'Attached image';
        previewButton.appendChild(image);

        const labelStack = document.createElement('span');
        labelStack.className = 'attachment-label-stack';
        const kind = document.createElement('span');
        kind.className = 'attachment-kind-label';
        kind.textContent = 'Image';
        labelStack.appendChild(kind);
        const source = document.createElement('span');
        source.className = 'attachment-source-label';
        source.textContent = attachment.label;
        labelStack.appendChild(source);
        previewButton.appendChild(labelStack);
        chip.appendChild(previewButton);
      } else {
        const label = document.createElement('span');
        label.textContent = attachment.label + ' [' + attachment.kind + ']';
        chip.appendChild(label);
      }

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '\u00d7';
      remove.title = 'Remove attachment';
      remove.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        vscode.postMessage({ type: 'removeAttachment', payload: attachment.id });
      });
      chip.appendChild(remove);
      attachmentList.appendChild(chip);
    }
  }

  function renderMessageAttachments(entry) {
    if (!entry || !entry.meta || !Array.isArray(entry.meta.promptAttachments) || entry.meta.promptAttachments.length === 0) {
      return null;
    }

    const gallery = document.createElement('div');
    gallery.className = 'message-attachment-gallery';

    entry.meta.promptAttachments.forEach(function (attachment) {
      const galleryPreviewSrc = attachment.kind === 'image' ? safeImageSrc(attachment.previewUri) : '';
      if (galleryPreviewSrc) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'message-attachment-card';
        button.title = 'Open attached screenshot';
        button.addEventListener('click', function () {
          openImageLightbox(galleryPreviewSrc, attachment.label);
        });

        const image = document.createElement('img');
        image.className = 'message-attachment-thumb';
        image.src = galleryPreviewSrc;
        image.alt = attachment.label || 'Attached image';
        button.appendChild(image);

        const label = document.createElement('span');
        label.className = 'message-attachment-label';
        label.textContent = attachment.label;
        button.appendChild(label);
        gallery.appendChild(button);
        return;
      }

      const pill = document.createElement('div');
      pill.className = 'message-attachment-pill';
      pill.textContent = attachment.label + ' [' + attachment.kind + ']';
      gallery.appendChild(pill);
    });

    return gallery;
  }

  function openImageLightbox(src, label) {
    if (!imageLightbox || !imageLightboxImage) {
      return;
    }

    // Checked again rather than trusted from the caller: this is a sink, and
    // the two callers above are not the only way somebody could reach it later.
    const safeSrc = safeImageSrc(src);
    if (!safeSrc) {
      return;
    }

    imageLightboxImage.src = safeSrc;
    imageLightboxImage.alt = label || 'Expanded image preview';
    if (imageLightboxCaption) {
      imageLightboxCaption.textContent = label || 'Attached image';
    }
    imageLightbox.classList.remove('hidden');
    imageLightbox.setAttribute('aria-hidden', 'false');
  }

  function closeImageLightbox() {
    if (!imageLightbox || !imageLightboxImage) {
      return;
    }

    imageLightbox.classList.add('hidden');
    imageLightbox.setAttribute('aria-hidden', 'true');
    imageLightboxImage.removeAttribute('src');
  }

  function renderOpenFiles(files) {
    var hasFiles = Array.isArray(files) && files.length > 0;
    openFilesSection.classList.toggle('hidden', !hasFiles);
    openFileLinks.innerHTML = '';
    if (!hasFiles) {
      return;
    }

    for (const file of files) {
      const chip = document.createElement('button');
      chip.className = 'chip open-file-chip' + (file.isActive ? ' active' : '');
      chip.textContent = file.path;
      chip.addEventListener('click', function () {
        vscode.postMessage({ type: 'attachOpenFile', payload: file.path });
      });
      openFileLinks.appendChild(chip);
    }
  }

  function collectDroppedItems(event, options) {
    var values = new Set();
    var uriList = event.dataTransfer.getData('text/uri-list');
    if (uriList) {
      var lines = uriList.split(/\r?\n/);
      for (var i = 0; i < lines.length; i++) {
        var trimmed = lines[i].trim();
        if (trimmed && !trimmed.startsWith('#')) {
          values.add(trimmed);
        }
      }
    }
    var plainText = event.dataTransfer.getData('text/plain');
    if ((options && options.includePlainText) !== false && plainText) {
      var ptLines = plainText.split(/\r?\n/);
      for (var j = 0; j < ptLines.length; j++) {
        var ptTrimmed = ptLines[j].trim();
        if (ptTrimmed && (looksLikeUrl(ptTrimmed) || looksLikePathLikeValue(ptTrimmed))) {
          values.add(ptTrimmed);
        }
      }
    }
    var fileList = event.dataTransfer.files || [];
    for (var k = 0; k < fileList.length; k++) {
      var file = fileList[k];
      if (file && typeof file.path === 'string' && file.path.length > 0) {
        values.add(file.path);
      } else if (file && typeof file.name === 'string' && file.name.length > 0) {
        values.add(file.name);
      }
    }
    return Array.from(values);
  }

  async function collectImportedItemsFromTransfer(dataTransfer, options) {
    var imports = [];
    if (!dataTransfer) {
      return imports;
    }

    var files = Array.from(dataTransfer.files || []);
    for (var index = 0; index < files.length; index += 1) {
      var serializedFile = await serializeTransferFile(files[index]);
      if (serializedFile) {
        imports.push(serializedFile);
      }
    }

    var rawDroppedItems = collectDroppedItems({ dataTransfer: dataTransfer }, options);
    for (var itemIndex = 0; itemIndex < rawDroppedItems.length; itemIndex += 1) {
      var item = rawDroppedItems[itemIndex];
      if (!item) {
        continue;
      }
      if (looksLikeUrl(item)) {
        imports.push({ transport: 'url', value: item });
        continue;
      }
      imports.push({ transport: 'workspace-path', value: item });
    }

    return dedupeImportedItems(imports);
  }

  function dedupeImportedItems(items) {
    var seen = new Set();
    var unique = [];
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      var key = JSON.stringify(item);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      unique.push(item);
    }
    return unique;
  }

  function serializeTransferFile(file) {
    return new Promise(function (resolve) {
      if (!file) {
        resolve(undefined);
        return;
      }

      var reader = new FileReader();
      reader.onerror = function () {
        resolve(undefined);
      };
      reader.onload = function () {
        var result = typeof reader.result === 'string' ? reader.result : '';
        var match = /^data:([^;,]+)?(?:;base64)?,([\s\S]+)$/.exec(result);
        if (!match) {
          resolve(undefined);
          return;
        }
        resolve({
          transport: 'inline-file',
          name: file.name || inferImportedFileName(file.type),
          mimeType: file.type || undefined,
          dataBase64: match[2],
        });
      };
      reader.readAsDataURL(file);
    });
  }

  function inferImportedFileName(mimeType) {
    if (/^image\//i.test(mimeType || '')) {
      return 'pasted-image.png';
    }
    if (/^audio\//i.test(mimeType || '')) {
      return 'pasted-audio.bin';
    }
    if (/^video\//i.test(mimeType || '')) {
      return 'pasted-video.bin';
    }
    return 'pasted-file.bin';
  }

  function looksLikeUrl(value) {
    return /^https?:\/\//i.test(String(value || '').trim());
  }

  function looksLikePathLikeValue(value) {
    var trimmed = String(value || '').trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) {
      return false;
    }
    return /^(?:[A-Za-z]:[\\/]|\\\\|\.{1,2}[\\/]|[^\s]+[\\/][^\s]+|[^\s]+\.[A-Za-z0-9]{1,12})$/.test(trimmed);
  }

  function setDropState(enabled) {
    dropHint.classList.toggle('dragover', enabled);
    composerShell.classList.toggle('dragover', enabled);
  }

  function setComposerAvailability(options) {
    options = options || {};
    var disablePrompt = Boolean(options.disablePrompt);
    var disableSend = Boolean(options.disableSend);
    var disableMode = Boolean(options.disableMode);
    var disableAttachments = Boolean(options.disableAttachments);
    var showStop = Boolean(options.showStop);
    promptInput.disabled = disablePrompt;
    sendPrompt.disabled = disableSend;
    sendMode.disabled = disableMode;
    attachFiles.disabled = disableAttachments;
    attachOpenFiles.disabled = disableAttachments;
    attachSelection.disabled = disableAttachments;
    attachProblems.disabled = disableAttachments;
    clearAttachments.disabled = disableAttachments;
    stopPrompt.disabled = !showStop;
    stopPrompt.classList.toggle('hidden', !showStop);
  }

  function getStatusDrivenComposerMode() {
    return isBusy ? 'steer' : 'send';
  }

  function isOneShotComposerMode(mode) {
    return mode === 'new-chat' || mode === 'new-session' || mode === 'new-loop';
  }

  function applyComposerModePreference(requestedMode, options) {
    options = options || {};
    var nextMode = typeof requestedMode === 'string' && requestedMode.length > 0
      ? requestedMode
      : getStatusDrivenComposerMode();

    if (isOneShotComposerMode(nextMode)) {
      // Always queue the one-shot intent, even if we're currently busy.
      // The submit path guards against submitting a one-shot while busy by
      // overriding the effective mode to 'steer', and it preserves the queued
      // mode so the intent is honoured on the next idle submission.
      queuedComposerMode = nextMode;
      nextMode = getStatusDrivenComposerMode();
    } else {
      if (options.clearQueuedMode !== false) {
        queuedComposerMode = undefined;
      }
      if (isBusy) {
        nextMode = 'steer';
      } else if (nextMode !== 'steer') {
        nextMode = 'send';
      }
    }

    // If a one-shot is still queued and we're idle, keep the select showing it
    if (!isBusy && queuedComposerMode && isOneShotComposerMode(queuedComposerMode)) {
      if (sendMode.value !== queuedComposerMode) {
        sendMode.value = queuedComposerMode;
      }
      return;
    }

    if (sendMode.value !== nextMode) {
      sendMode.value = nextMode;
    }
  }

  function updateComposerAvailability() {
    var isRun = Boolean(latestState && latestState.activeSurface === 'run');
    var isSteerMode = sendMode.value === 'steer';
    setComposerAvailability({
      disablePrompt: isRun,
      disableSend: isRun || (isBusy && !isSteerMode),
      disableMode: isRun,
      disableAttachments: isRun || isBusy,
      showStop: !isRun && isBusy,
    });
  }

  function canSubmitPromptWithMode(mode) {
    if (latestState && latestState.activeSurface === 'run') {
      return false;
    }
    if (mode === 'steer') {
      return !promptInput.disabled;
    }
    return !sendPrompt.disabled;
  }

  function cancelComposerFocusRestore() {
    if (composerFocusRestoreHandle !== null) {
      clearTimeout(composerFocusRestoreHandle);
      composerFocusRestoreHandle = null;
    }
  }

  function isComposerFocusTarget(element) {
    return Boolean(
      element
      && composerShell
      && element instanceof Element
      && composerShell.contains(element)
    );
  }

  function submitPrompt(modeOverride) {
    // A new message means the previous stop, whatever became of it, is history.
    stopRequested = false;
    if (isSearchMode) {
      // In search mode, do not send chat prompt
      if (searchBtn) searchBtn.click();
      return;
    }
    var effectiveMode = typeof modeOverride === 'string'
      ? modeOverride
      : (queuedComposerMode || sendMode.value || getStatusDrivenComposerMode());
    var overriddenToSteer = false;
    if (isBusy && effectiveMode !== 'steer') {
      effectiveMode = 'steer';
      overriddenToSteer = true;
    }
    if (!canSubmitPromptWithMode(effectiveMode)) {
      return;
    }
    var prompt = promptInput.value;
    requestTranscriptAutoScroll();
    vscode.postMessage({ type: 'submitPrompt', payload: { prompt: prompt, mode: effectiveMode } });
    recordPromptHistory(prompt);
    promptInput.value = '';
    // Preserve a queued one-shot mode (e.g. 'new-session') when this submission
    // was forced to 'steer' due to a busy state — the user's intent should apply
    // to their next idle message, not be silently discarded.
    if (!overriddenToSteer) {
      queuedComposerMode = undefined;
    }
    applyComposerModePreference(getStatusDrivenComposerMode(), { clearQueuedMode: true });
    updateComposerAvailability();
    resetPromptHistoryNavigation('');
    focusPromptInputAtEnd();
  }

  function focusPromptInputAtEnd(options) {
    var force = Boolean(options && options.force);
    if (!promptInput || promptInput.disabled) {
      return;
    }
    if (latestState && latestState.activeSurface === 'run') {
      return;
    }
    // Only restore focus if this webview is focused
    if (!force) {
      if (!document.hasFocus()) {
        return;
      }
      // If the active element is not in this webview, do not steal focus
      var activeElement = document.activeElement;
      if (activeElement && activeElement !== document.body && !isComposerFocusTarget(activeElement)) {
        return;
      }
      if (!shouldRestoreComposerFocus && activeElement && activeElement !== document.body) {
        return;
      }
    }
    // Defensive: double-check this webview is focused before restoring
    if (!document.hasFocus()) {
      return;
    }
    shouldRestoreComposerFocus = true;
    promptInput.focus();
    if (typeof promptInput.setSelectionRange === 'function') {
      var cursor = promptInput.value.length;
      promptInput.setSelectionRange(cursor, cursor);
    }
  }

  function scheduleComposerFocusRestore(options) {
    var force = Boolean(options && options.force);
    if (!promptInput || promptInput.disabled) {
      return;
    }
    if (latestState && latestState.activeSurface === 'run') {
      return;
    }
    // Only restore focus if this webview is focused
    if (!force) {
      if (!document.hasFocus()) {
        return;
      }
      var activeElement = document.activeElement;
      if (activeElement && activeElement !== document.body && !isComposerFocusTarget(activeElement)) {
        return;
      }
      if (!shouldRestoreComposerFocus && activeElement && activeElement !== document.body) {
        return;
      }
    }
    // Defensive: double-check this webview is focused before restoring
    if (!document.hasFocus()) {
      return;
    }
    cancelComposerFocusRestore();
    composerFocusRestoreHandle = window.setTimeout(function () {
      composerFocusRestoreHandle = null;
      focusPromptInputAtEnd({ force: force });
    }, 0);
  }

  function renderComposerHintContent(title, items) {
    composerHint.innerHTML = '';

    var heading = document.createElement('div');
    heading.className = 'composer-hint-title';
    heading.textContent = title;
    composerHint.appendChild(heading);

    var list = document.createElement('ul');
    list.className = 'composer-hint-list';
    for (var index = 0; index < items.length; index += 1) {
      var item = document.createElement('li');
      item.textContent = items[index];
      list.appendChild(item);
    }
    composerHint.appendChild(list);
  }

  function extractLatestUserPrompt(state) {
    if (!state || !Array.isArray(state.transcript)) {
      return '';
    }
    for (var index = state.transcript.length - 1; index >= 0; index -= 1) {
      var entry = state.transcript[index];
      if (entry && entry.role === 'user' && typeof entry.content === 'string' && entry.content.trim().length > 0) {
        return entry.content.trim();
      }
    }
    return '';
  }

  function extractLatestAssistantEntry(state) {
    if (!state || !Array.isArray(state.transcript)) {
      return undefined;
    }
    for (var index = state.transcript.length - 1; index >= 0; index -= 1) {
      var entry = state.transcript[index];
      if (entry && entry.role === 'assistant') {
        return entry;
      }
    }
    return undefined;
  }

  function truncateHintText(value, maxLength) {
    if (typeof value !== 'string') {
      return '';
    }
    var normalized = value.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) {
      return normalized;
    }
    return normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd() + '\u2026';
  }

  function buildContextAwareHintItems(state, kind) {
    var items = [];
    if (!state || kind === 'run') {
      return items;
    }

    var latestUserPrompt = extractLatestUserPrompt(state).toLowerCase();
    var latestAssistantEntry = extractLatestAssistantEntry(state);
    var currentMode = typeof sendMode.value === 'string' && sendMode.value.length > 0 ? sendMode.value : (state.composerMode || 'send');
    var attachments = Array.isArray(state.attachments) ? state.attachments : [];
    var approvals = Array.isArray(state.pendingToolApprovals) ? state.pendingToolApprovals : [];
    var runs = state.pendingRunReview && Array.isArray(state.pendingRunReview.runs)
      ? state.pendingRunReview.runs
      : [];

    if (state.recoveryNotice && typeof state.recoveryNotice.summary === 'string' && state.recoveryNotice.summary.trim().length > 0) {
      items.push('Direct recovery mode is active for this turn, so AtlasMind should skip redundant clarification and move to the next concrete safe corrective action.');
    }

    if (currentMode === 'steer' && kind !== 'busy') {
      items.push('Steer mode is selected, so Enter will redirect the current line of work instead of starting from scratch.');
    }

    if (attachments.length > 0) {
      items.push('You already attached ' + attachments.length + ' file' + (attachments.length === 1 ? '' : 's') + ', so AtlasMind can use that context without you re-pasting it.');
    }

    if (approvals.length > 0) {
      items.push('A tool approval is waiting below the transcript. Approve or deny it there before asking AtlasMind why execution is paused.');
    }

    if (state.pendingRunReview && state.pendingRunReview.totalPendingFiles > 0) {
      items.push('An autonomous review is waiting for ' + state.pendingRunReview.totalPendingFiles + ' changed file' + (state.pendingRunReview.totalPendingFiles === 1 ? '' : 's') + '. Open the run review before asking for another execution pass.');
    }

    if (latestAssistantEntry && latestAssistantEntry.meta && Array.isArray(latestAssistantEntry.meta.quickReplies) && latestAssistantEntry.meta.quickReplies.length > 0) {
      items.push('Quick-reply buttons are shown below the last reply — click one to respond in a single tap, or type a custom reply here.');
    } else if (latestAssistantEntry && latestAssistantEntry.meta && Array.isArray(latestAssistantEntry.meta.suggestedFollowups) && latestAssistantEntry.meta.suggestedFollowups.length > 0) {
      items.push('AtlasMind already exposed follow-up controls on the latest assistant reply. Pick an option and press Proceed for a faster next step than typing from scratch.');
    } else if (latestAssistantEntry && latestAssistantEntry.meta && typeof latestAssistantEntry.meta.followupQuestion === 'string' && latestAssistantEntry.meta.followupQuestion.trim().length > 0) {
      items.push('The last reply ended with a next-step question: ' + truncateHintText(latestAssistantEntry.meta.followupQuestion, 96));
    }

    if (/(fix|debug|error|failing|broken|issue|bug|regression|test)/.test(latestUserPrompt)) {
      items.push('This looks like a fix or debugging thread, so attaching the failing file, error text, or test name usually gets a more direct edit.');
    }

    if (/(refactor|cleanup|restructure|rename|organize)/.test(latestUserPrompt)) {
      items.push('This looks like a refactor request. If scope matters, say which files or boundaries should stay unchanged before sending.');
    }

    if (/(document|docs|readme|changelog|wiki)/.test(latestUserPrompt)) {
      items.push('This looks documentation-heavy, so calling out the target audience or exact doc surface can keep AtlasMind from updating too broadly.');
    }

    if (/(plan|design|architect|approach|brainstorm|idea)/.test(latestUserPrompt)) {
      items.push('This reads like planning work. Switching to New Chat can help keep design exploration separate from implementation follow-through.');
    }

    if (/(image|screenshot|diagram|ui|layout|icon|visual|tooltip|panel)/.test(latestUserPrompt) && attachments.length === 0) {
      items.push('If the request is visual, attach a screenshot or the affected file so AtlasMind can respond with tighter UI-specific changes.');
    }

    if (/(terminal|powershell|bash|cmd|shell|script|command)/.test(latestUserPrompt)) {
      items.push('If you want AtlasMind to run a shell command, the @t terminal aliases in the composer can launch it as a managed terminal action.');
    }

    if (kind === 'busy' && latestUserPrompt.length > 0) {
      items.push('If the current answer is drifting, press Ctrl/Cmd+Enter with a tighter instruction to steer the active response instead of waiting for it to finish.');
    }

    return items.slice(0, 4);
  }

  function setComposerHintContent(kind) {
    var items;
    if (kind === 'run') {
      renderComposerHintContent('Run inspector', [
        'Switch back to a chat thread to send another prompt.',
        'Open the Project Run Center to pause, approve, or resume autonomous batches.',
      ]);
      return;
    }

    if (kind === 'busy') {
      items = [
        'Switch send mode to Steer to interrupt and redirect the current request.',
        'Use Stop to cancel the active response.',
        'Up and Down recall recent prompts when the caret is already at the start or end of the composer.',
      ].concat(buildContextAwareHintItems(latestState, kind));
      renderComposerHintContent('While AtlasMind is responding', items);
      return;
    }

    items = [
      'Enter uses the selected send mode.',
      'Shift+Enter starts a new chat thread.',
      'Ctrl/Cmd+Enter sends as Steer.',
      'Alt+Enter inserts a newline.',
      'Up and Down recall recent prompts when the caret is already at the start or end of the composer.',
      'Use aliases like @tps, @tpowershell, @tpwsh, @tgit, @tbash, or @tcmd to launch a managed terminal run.',
    ].concat(buildContextAwareHintItems(latestState, kind));
    renderComposerHintContent('Composer shortcuts', items);
  }

  function renderRecoveryNotice(notice) {
    if (!recoveryNotice || !recoveryNoticeTitle || !recoveryNoticeSummary) {
      return;
    }

    var hasNotice = Boolean(notice && typeof notice.summary === 'string' && notice.summary.trim().length > 0);
    recoveryNotice.classList.toggle('hidden', !hasNotice);
    if (!hasNotice) {
      recoveryNotice.removeAttribute('data-tone');
      recoveryNoticeSummary.textContent = '';
      return;
    }

    recoveryNotice.setAttribute('data-tone', notice.tone === 'recent' ? 'recent' : 'active');
    recoveryNoticeTitle.textContent = typeof notice.title === 'string' && notice.title.trim().length > 0
      ? notice.title
      : 'Direct recovery mode';
    recoveryNoticeSummary.textContent = notice.summary;
  }

  function insertComposerTextAtSelection(text) {
    if (promptInput.disabled) {
      return;
    }

    if (typeof promptInput.setRangeText === 'function'
      && typeof promptInput.selectionStart === 'number'
      && typeof promptInput.selectionEnd === 'number') {
      var nextStart = promptInput.selectionStart + text.length;
      promptInput.setRangeText(text, promptInput.selectionStart, promptInput.selectionEnd, 'end');
      promptInput.focus();
      if (typeof promptInput.setSelectionRange === 'function') {
        promptInput.setSelectionRange(nextStart, nextStart);
      }
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }

    promptInput.value = (promptInput.value || '') + text;
    promptInput.focus();
    promptInput.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function recordPromptHistory(prompt) {
    var normalized = typeof prompt === 'string' ? prompt.trim() : '';
    if (!normalized) {
      return;
    }
    if (promptHistory[promptHistory.length - 1] !== normalized) {
      promptHistory.push(normalized);
      if (promptHistory.length > PROMPT_HISTORY_LIMIT) {
        promptHistory = promptHistory.slice(-PROMPT_HISTORY_LIMIT);
      }
    }
    resetPromptHistoryNavigation('');
    persistUiState();
  }

  function resetPromptHistoryNavigation(nextDraft) {
    promptHistoryIndex = null;
    promptHistoryDraft = typeof nextDraft === 'string' ? nextDraft : promptInput.value;
  }

  function setPromptValueFromHistory(value) {
    suppressPromptHistoryReset = true;
    promptInput.value = value;
    focusPromptInputAtEnd();
    suppressPromptHistoryReset = false;
  }

  function canNavigatePromptHistory(direction) {
    if (!promptInput || promptInput.disabled) {
      return false;
    }
    if (typeof promptInput.selectionStart !== 'number' || typeof promptInput.selectionEnd !== 'number') {
      return false;
    }
    if (promptInput.selectionStart !== promptInput.selectionEnd) {
      return false;
    }

    var value = promptInput.value || '';
    var cursor = promptInput.selectionStart;
    if (direction < 0) {
      return value.slice(0, cursor).indexOf('\n') === -1;
    }
    return value.slice(cursor).indexOf('\n') === -1;
  }

  function navigatePromptHistory(direction) {
    if (!Array.isArray(promptHistory) || promptHistory.length === 0) {
      return false;
    }
    if (direction > 0 && promptHistoryIndex === null) {
      return false;
    }

    if (promptHistoryIndex === null) {
      promptHistoryDraft = promptInput.value;
      promptHistoryIndex = promptHistory.length;
    }

    var nextIndex = promptHistoryIndex + direction;
    if (nextIndex < 0) {
      nextIndex = 0;
    }

    if (nextIndex >= promptHistory.length) {
      resetPromptHistoryNavigation(promptHistoryDraft);
      setPromptValueFromHistory(promptHistoryDraft);
      return true;
    }

    promptHistoryIndex = nextIndex;
    setPromptValueFromHistory(promptHistory[promptHistoryIndex]);
    return true;
  }

  function renderPendingApprovals(requests) {
    pendingApprovals.innerHTML = '';
    var hasRequests = Array.isArray(requests) && requests.length > 0;
    pendingApprovals.classList.toggle('hidden', !hasRequests);
    if (!hasRequests) {
      return;
    }

    for (var i = 0; i < requests.length; i += 1) {
      var request = requests[i];
      var card = document.createElement('div');
      card.className = 'approval-card';

      var header = document.createElement('div');
      header.className = 'approval-card-header';

      var heading = document.createElement('div');
      heading.className = 'approval-card-heading';

      var icon = document.createElement('div');
      icon.className = 'approval-alert-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = [
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">',
        '<path d="M8 2.25 13.5 12.5H2.5L8 2.25Z"/>',
        '<path d="M8 6v3.1"/>',
        '<path d="M8 11.35h.01"/>',
        '</svg>',
      ].join('');
      heading.appendChild(icon);

      var title = document.createElement('div');
      title.className = 'approval-card-title';
      title.textContent = request.title || 'Tool approval required';
      heading.appendChild(title);
      header.appendChild(heading);

      var badge = document.createElement('div');
      badge.className = 'approval-risk-badge ' + (request.risk || 'low');
      badge.textContent = String(request.risk || 'low').toUpperCase() + ' RISK';
      header.appendChild(badge);
      card.appendChild(header);

      var toolName = document.createElement('div');
      toolName.className = 'approval-tool-name';
      toolName.textContent = request.toolName;
      card.appendChild(toolName);

      var summary = document.createElement('div');
      summary.className = 'approval-summary';
      summary.textContent = request.summary;
      card.appendChild(summary);

      if (request.detail) {
        var detail = document.createElement('div');
        detail.className = 'approval-detail';
        detail.textContent = request.detail;
        card.appendChild(detail);
      }

      var meta = document.createElement('div');
      meta.className = 'approval-meta';
      meta.textContent = 'Category: ' + request.category + ' • Task: ' + request.taskId;
      card.appendChild(meta);

      var allowedDecisions = Array.isArray(request.allowedDecisions) && request.allowedDecisions.length > 0
        ? request.allowedDecisions
        : ['allow-once', 'allow-category', 'bypass-task', 'autopilot', 'deny'];
      var decisionLabels = request.decisionLabels || {};
      var actions = document.createElement('div');
      actions.className = 'approval-actions';
      for (var decisionIndex = 0; decisionIndex < allowedDecisions.length; decisionIndex += 1) {
        var decision = allowedDecisions[decisionIndex];
        var label = decisionLabels[decision]
          || (decision === 'allow-once' ? 'Allow Once'
            : decision === 'allow-category' ? 'Allow all of this kind for this task'
            : decision === 'bypass-task' ? 'Bypass Approvals'
              : decision === 'autopilot' ? 'Autopilot'
                : decision === 'acknowledge-source' ? 'Allow for this task — I’ve seen the source'
                  : 'Deny');
        actions.appendChild(createApprovalButton(label, request.id, decision, decision === 'deny' ? 'danger' : undefined));
      }
      card.appendChild(actions);

      pendingApprovals.appendChild(card);
    }
  }

  function renderLoopDecision(decision) {
    if (!pendingLoopDecision) {
      return;
    }
    pendingLoopDecision.innerHTML = '';
    var hasDecision = decision && Array.isArray(decision.options) && decision.options.length > 0;
    pendingLoopDecision.classList.toggle('hidden', !hasDecision);
    if (!hasDecision) {
      return;
    }

    var card = document.createElement('div');
    card.className = 'approval-card';

    var title = document.createElement('div');
    title.className = 'approval-card-title';
    title.textContent = decision.title || 'Mission decision required';
    card.appendChild(title);

    if (decision.detail) {
      var detail = document.createElement('div');
      detail.className = 'approval-detail';
      detail.textContent = decision.detail;
      card.appendChild(detail);
    }

    var actions = document.createElement('div');
    actions.className = 'approval-actions';
    for (var i = 0; i < decision.options.length; i += 1) {
      actions.appendChild(createLoopDecisionButton(decision.id, decision.options[i]));
    }
    card.appendChild(actions);

    pendingLoopDecision.appendChild(card);
  }

  // The setup walkthrough asks its one real question here — which way you run
  // Buzz — so it can be answered by clicking rather than by typing a command.
  function renderGuideChoice(choice) {
    if (!pendingGuideChoice) {
      return;
    }
    pendingGuideChoice.innerHTML = '';
    var hasChoice = choice && Array.isArray(choice.options) && choice.options.length > 0;
    pendingGuideChoice.classList.toggle('hidden', !hasChoice);
    if (!hasChoice) {
      return;
    }

    var card = document.createElement('div');
    card.className = 'approval-card';

    var title = document.createElement('div');
    title.className = 'approval-card-title';
    title.textContent = choice.title || 'Choose one';
    card.appendChild(title);

    if (choice.detail) {
      var detail = document.createElement('div');
      detail.className = 'approval-detail';
      detail.textContent = choice.detail;
      card.appendChild(detail);
    }

    var actions = document.createElement('div');
    actions.className = 'approval-actions';
    for (var i = 0; i < choice.options.length; i += 1) {
      actions.appendChild(createLoopDecisionButton(choice.id, choice.options[i]));
    }
    card.appendChild(actions);
    pendingGuideChoice.appendChild(card);
  }

  function createLoopDecisionButton(decisionId, option) {
    var button = document.createElement('button');
    button.type = 'button';
    if (option.kind === 'danger') {
      button.classList.add('danger');
    }
    button.textContent = option.label;
    button.addEventListener('click', function () {
      vscode.postMessage({
        type: 'resolveLoopDecision',
        payload: { id: decisionId, choice: option.id },
      });
      scheduleComposerFocusRestore({ force: true });
    });
    return button;
  }

  function createApprovalButton(label, requestId, decision, extraClass) {
    var button = document.createElement('button');
    button.type = 'button';
    if (extraClass) {
      button.classList.add(extraClass);
    }
    button.textContent = label;
    button.addEventListener('click', function () {
      vscode.postMessage({
        type: 'resolveToolApproval',
        payload: { requestId: requestId, decision: decision },
      });
      scheduleComposerFocusRestore({ force: true });
    });
    return button;
  }

  function renderStreamingThought(lines) {
    if (!lines || !lines.trim()) {
      return null;
    }
    var lineArray = lines.split('\n').filter(function (l) { return l.trim().length > 0; });
    var normalizedLines = lineArray.map(function (line) {
      var toolData = parseToolExecutionMessage(line);
      if (toolData && typeof toolData.humanReadable === 'string' && toolData.humanReadable.trim()) {
        return toolData.humanReadable.trim();
      }
      return line;
    });
    if (lineArray.length === 0) {
      return null;
    }
    var container = document.createElement('div');
    container.className = 'streaming-thought-details thought-details';

    var latest = document.createElement('div');
    latest.className = 'streaming-thought-latest';
    latest.textContent = normalizedLines[normalizedLines.length - 1];
    container.appendChild(latest);

    if (normalizedLines.length > 1) {
      var details = document.createElement('details');
      details.className = 'streaming-thought-history transcript-disclosure';

      var summary = createDisclosureSummary('Working', (normalizedLines.length - 1) + ' step' + ((normalizedLines.length - 1) === 1 ? '' : 's') + ' taken');
      details.appendChild(summary);

      var body = document.createElement('div');
      body.className = 'transcript-disclosure-body';
      var list = document.createElement('ul');
      list.className = 'streaming-thought-list thought-list';
      for (var i = 0; i < normalizedLines.length; i += 1) {
        var li = document.createElement('li');
        li.textContent = normalizedLines[i];
        list.appendChild(li);
      }
      body.appendChild(list);
      details.appendChild(body);
      container.appendChild(details);
    }

    return container;
  }

  function buildEmptyAssistantFallback(entry) {
    if (!entry || entry.role !== 'assistant') {
      return '';
    }
    var meta = entry.meta || {};
    var followupQuestion = typeof meta.followupQuestion === 'string' ? meta.followupQuestion.trim() : '';
    if (meta.iterationLimitHit) {
      var hasRaiseSuggestion = typeof meta.suggestedIterationLimit === 'number' || typeof meta.suggestedToolCallsPerTurnLimit === 'number';
      var limitMsg = hasRaiseSuggestion
        ? 'Atlas paused after reaching the execution limit. Choose a raised limit to continue automatically, or select Continue to keep going at the current one.'
        : 'Atlas paused after reaching the current execution limit. Select Continue or say "Proceed" to keep going.';
      return (followupQuestion ? followupQuestion + '\n\n' : '') + limitMsg;
    }
    if (followupQuestion) {
      if (Array.isArray(meta.quickReplies) && meta.quickReplies.length > 0) {
        return followupQuestion + '\n\nChoose an option below, or type a different response.';
      }
      return followupQuestion + '\n\nSay "Proceed" to continue, or pick a follow-up option below.';
    }
    if (meta.thoughtSummary && typeof meta.thoughtSummary.summary === 'string' && meta.thoughtSummary.summary.trim()) {
      var thoughtSummary = meta.thoughtSummary.summary.trim();
      if (!/^Answered from context/i.test(thoughtSummary)) {
        return thoughtSummary + '\n\nSay "Proceed" to continue, or tell Atlas what to do next.';
      }
    }
    return 'No usable answer was returned. Retry the request, or review Model Providers to see which routes are currently eligible.';
  }

  function captureDisclosureState() {
    var openDetails = new Set();
    var openModelDropdowns = new Set();
    var detEls = transcript.querySelectorAll('details[open]');
    for (var i = 0; i < detEls.length; i++) {
      var det = detEls[i];
      var entryEl = det.closest('[data-entry-id]');
      if (!entryEl) { continue; }
      var cls = Array.prototype.slice.call(det.classList).find(function (c) { return c !== 'transcript-disclosure'; }) || 'details';
      openDetails.add(entryEl.getAttribute('data-entry-id') + ':' + cls);
    }
    var openLists = transcript.querySelectorAll('.model-badge-list.open');
    for (var j = 0; j < openLists.length; j++) {
      var listEntryEl = openLists[j].closest('[data-entry-id]');
      if (listEntryEl) { openModelDropdowns.add(listEntryEl.getAttribute('data-entry-id')); }
    }
    return { openDetails: openDetails, openModelDropdowns: openModelDropdowns };
  }

  function restoreDisclosureState(saved) {
    if (saved.openDetails.size === 0 && saved.openModelDropdowns.size === 0) { return; }
    var detEls = transcript.querySelectorAll('details');
    for (var i = 0; i < detEls.length; i++) {
      var det = detEls[i];
      var entryEl = det.closest('[data-entry-id]');
      if (!entryEl) { continue; }
      var cls = Array.prototype.slice.call(det.classList).find(function (c) { return c !== 'transcript-disclosure'; }) || 'details';
      if (saved.openDetails.has(entryEl.getAttribute('data-entry-id') + ':' + cls)) {
        det.setAttribute('open', '');
      }
    }
    if (saved.openModelDropdowns.size > 0) {
      var lists = transcript.querySelectorAll('.model-badge-list');
      for (var j = 0; j < lists.length; j++) {
        var listEntryEl = lists[j].closest('[data-entry-id]');
        if (listEntryEl && saved.openModelDropdowns.has(listEntryEl.getAttribute('data-entry-id'))) {
          lists[j].classList.add('open');
        }
      }
    }
  }

  /**
   * What the transcript currently shows, so a re-render can tell whether
   * anything actually moved.
   *
   * `renderTranscript` rebuilt every bubble on every call, and it is called on
   * each streamed chunk — so a long answer tore down and rebuilt the whole
   * conversation dozens of times. That is O(n) per token batch on a transcript
   * that only grows, it destroys any selection or focus inside the transcript
   * while the user is reading, and with `aria-live` on the container it asked a
   * screen reader to re-announce the entire conversation each time.
   */
  var renderedEntryIds = [];
  var lastRenderContext = null;
  /** True from the moment Stop is clicked until the turn actually ends. */
  var stopRequested = false;

  /**
   * Re-render only what changed, falling back to a full render whenever that
   * cannot be established cheaply.
   *
   * The fast path is deliberately narrow: it runs **only while a turn is in
   * flight**, which is the burst this exists for, and only when the entries
   * already on screen are an unchanged prefix of the incoming ones. Anything
   * else — a deletion, a reorder, a session switch, a selection change, search
   * mode — takes the full path. The turn's final render always arrives with
   * `busy` false, so the steady state is rebuilt in full and any drift the fast
   * path could have introduced lasts at most one frame.
   */
  function renderTranscriptDelta(entries, busy, selectedMessageId, runs, selectedRun, busyAssistantMessageId, streamingThought, streamingModels) {
    var incomingIds = Array.isArray(entries)
      ? entries.map(function (entry) { return entry && entry.id ? entry.id : ''; })
      : [];
    var canPatch = busy
      && !isSearchMode
      && !selectedMessageId
      && lastRenderContext !== null
      && incomingIds.length >= renderedEntryIds.length
      && renderedEntryIds.length > 0
      && incomingIds.every(function (id) { return id !== ''; })
      && renderedEntryIds.every(function (id, index) { return incomingIds[index] === id; })
      && transcript.querySelectorAll('[data-entry-id]').length === renderedEntryIds.length;

    if (!canPatch) {
      renderTranscript(entries, busy, selectedMessageId, runs, selectedRun, busyAssistantMessageId, streamingThought, streamingModels);
      renderedEntryIds = incomingIds;
      return;
    }

    var savedDisclosure = captureDisclosureState();
    var ctx = {
      busy: busy,
      busyAssistantMessageId: busyAssistantMessageId,
      lastAssistantIndex: findLastAssistantIndex(entries),
      selectedMessageId: selectedMessageId,
      streamingModels: streamingModels,
      streamingThought: streamingThought,
      runsByMessageId: lastRenderContext.runsByMessageId,
      sessionModels: lastRenderContext.sessionModels,
      selectedRun: selectedRun,
    };

    // The last bubble already on screen is the one being written into, so it is
    // the only existing element that can have changed.
    var tailIndex = renderedEntryIds.length - 1;
    var tailElement = transcript.querySelector('[data-entry-id="' + cssEscape(renderedEntryIds[tailIndex]) + '"]');
    if (tailElement && tailElement.parentNode === transcript) {
      transcript.replaceChild(buildMessageElement(entries[tailIndex], tailIndex, ctx), tailElement);
    }

    for (var index = renderedEntryIds.length; index < entries.length; index += 1) {
      transcript.appendChild(buildMessageElement(entries[index], index, ctx));
    }

    restoreDisclosureState(savedDisclosure);
    renderedEntryIds = incomingIds;
    lastRenderContext = ctx;
    maybeScrollTranscriptToBottom();
  }

  /** Redraw the thread from the last state the host sent, with current local flags. */
  function renderTranscriptFromLatestState() {
    if (!latestState || latestState.activeSurface === 'run') {
      return;
    }
    renderTranscript(
      latestState.transcript,
      isBusy,
      latestState.selectedMessageId,
      latestState.projectRuns,
      latestState.selectedRun,
      latestState.busyAssistantMessageId,
      latestState.streamingThought,
      latestState.streamingModels,
    );
  }

  /** Index of the final assistant entry, or -1. Shared by both render paths. */
  function findLastAssistantIndex(entries) {
    for (var index = entries.length - 1; index >= 0; index -= 1) {
      if (entries[index] && entries[index].role === 'assistant') {
        return index;
      }
    }
    return -1;
  }

  /**
   * One transcript bubble, built and returned rather than appended.
   *
   * Extracted from `renderTranscript` so a single message can be rebuilt on
   * its own. The full renderer and the incremental one share this, which is
   * the point: two builders would drift, and the divergence would only show
   * up mid-stream, which is the hardest place to notice anything.
   */
  function buildMessageElement(entry, index, ctx) {
    var busy = ctx.busy;
    var busyAssistantMessageId = ctx.busyAssistantMessageId;
    var lastAssistantIndex = ctx.lastAssistantIndex;
    var selectedMessageId = ctx.selectedMessageId;
    var streamingModels = ctx.streamingModels;
    var streamingThought = ctx.streamingThought;
    var runsByMessageId = ctx.runsByMessageId;
    var sessionModels = ctx.sessionModels;
    var selectedRun = ctx.selectedRun;

    var item = document.createElement('div');
    item.className = 'chat-message ' + (entry.role === 'user' ? 'user' : 'assistant');
    if (entry.id) {
      item.setAttribute('data-entry-id', entry.id);
    }
    if (selectedMessageId && entry.id === selectedMessageId) {
      item.classList.add('selected-message');
    }
    var showThinking = busy && entry.role === 'assistant' && (busyAssistantMessageId ? entry.id === busyAssistantMessageId : index === lastAssistantIndex);
    if (showThinking) {
      item.classList.add('pending');
    }

    var header = document.createElement('div');
    header.className = 'chat-message-header';

    var role = document.createElement('div');
    role.className = 'chat-role';
    role.textContent = entry.role === 'user' ? 'You' : 'AtlasMind';
    header.appendChild(role);

    if (entry.role === 'assistant') {
      var isLiveEntry = showThinking && Array.isArray(streamingModels) && streamingModels.length > 0;
      var badgeModelList = null;
      var badgeCurrentModel = null;
      var badgePriorCount = 0;

      if (isLiveEntry) {
        badgeModelList = streamingModels;
        badgeCurrentModel = streamingModels[streamingModels.length - 1];
        badgePriorCount = streamingModels.length - 1;
      } else if (entry.meta && entry.meta.modelUsed) {
        if (Array.isArray(entry.meta.modelsUsed) && entry.meta.modelsUsed.length > 1) {
          badgeModelList = entry.meta.modelsUsed;
          badgeCurrentModel = entry.meta.modelUsed;
          badgePriorCount = entry.meta.modelsUsed.length - 1;
        } else if (entry.meta.modelUsed === 'multiple routed models' && sessionModels.length > 0) {
          badgeModelList = sessionModels;
          badgeCurrentModel = sessionModels[sessionModels.length - 1];
          badgePriorCount = sessionModels.length - 1;
        } else {
          badgeCurrentModel = entry.meta.modelUsed;
        }
      }

      if (badgeCurrentModel) {
        var badgeWrap = document.createElement('div');
        badgeWrap.className = 'model-badge-dropdown';

        var hasMultiple = badgePriorCount > 0;
        // A real button when it opens something. It was a div with a click
        // handler, so it could never take focus -- which made the dropdown
        // unreachable by keyboard and left the Escape handler below and the
        // badge.focus() call inside it as dead code.
        var badge = document.createElement(hasMultiple ? 'button' : 'div');
        if (hasMultiple) {
          badge.type = 'button';
          badge.setAttribute('aria-haspopup', 'true');
          badge.setAttribute('aria-expanded', 'false');
        }
        badge.className = 'chat-model-badge' + (hasMultiple ? ' expandable' : '');

        var nameSpan = document.createElement('span');
        nameSpan.textContent = badgeCurrentModel;
        badge.appendChild(nameSpan);

        if (isLiveEntry) {
          var liveDot = document.createElement('span');
          liveDot.className = 'live-dot';
          badge.appendChild(liveDot);
        }

        if (hasMultiple) {
          var countSpan = document.createElement('span');
          countSpan.className = 'model-badge-count';
          countSpan.textContent = '(+' + badgePriorCount + ')';
          badge.appendChild(countSpan);
        }

        badgeWrap.appendChild(badge);

        if (hasMultiple && badgeModelList) {
          var list = document.createElement('div');
          list.className = 'model-badge-list';
          var listLabel = document.createElement('div');
          listLabel.className = 'model-badge-list-label';
          listLabel.textContent = isLiveEntry ? 'Models used so far' : 'Models used in this reply';
          list.appendChild(listLabel);
          for (var mi = 0; mi < badgeModelList.length; mi++) {
            var listItem = document.createElement('div');
            listItem.className = 'model-badge-list-item' + (badgeModelList[mi] === badgeCurrentModel ? ' current' : '');
            listItem.textContent = badgeModelList[mi];
            list.appendChild(listItem);
          }
          badgeWrap.appendChild(list);

          // Close-on-outside-click is armed when the menu opens, not when the
          // message renders. The previous version registered at render time
          // and unbound itself on the first document click anywhere — which
          // in practice happened long before the menu was ever opened, so the
          // dropdown then stayed open until the badge was clicked again.
          var closeOnOutsideClick = function () {
            list.classList.remove('open');
            badge.setAttribute('aria-expanded', 'false');
          };

          var setOpen = function (willOpen) {
            list.classList.toggle('open', willOpen);
            badge.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
            if (willOpen) {
              document.addEventListener('click', closeOnOutsideClick, { once: true });
            } else {
              document.removeEventListener('click', closeOnOutsideClick);
            }
          };

          badge.addEventListener('click', function (e) {
            e.stopPropagation();
            setOpen(!list.classList.contains('open'));
          });

          // On the badge, not the list: the badge is what holds focus, so this
          // is the element the Escape key will actually reach.
          badge.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && list.classList.contains('open')) {
              e.stopPropagation();
              setOpen(false);
            }
          });
        }

        header.appendChild(badgeWrap);
      }
    }

    var content = document.createElement('div');
    content.className = 'chat-content';
    if (showThinking) {
      // The one live region in the transcript, and only while this turn is being
      // written. The container used to carry it, so every re-render asked a
      // screen reader to read the whole conversation again.
      content.setAttribute('aria-live', 'polite');
      content.setAttribute('aria-atomic', 'false');
    }
    renderMarkdownContent(content, entry.content || (showThinking ? '' : (entry.role === 'assistant' ? buildEmptyAssistantFallback(entry) : '')));

    item.appendChild(header);
    if (content.childNodes.length > 0) {
      item.appendChild(content);
    }

    var messageAttachments = renderMessageAttachments(entry);
    if (messageAttachments) {
      item.appendChild(messageAttachments);
    }

    if (entry.role === 'user' && entry.id) {
      item.appendChild(renderMessageDeleteRow(entry.id, entry));
    }

    var linkedRuns = entry.id ? (runsByMessageId.get(entry.id) || []) : [];
    if (entry.role === 'assistant' && (entry.id || (entry.meta && entry.meta.thoughtSummary))) {
      item.appendChild(renderAssistantFooter(entry, linkedRuns, selectedRun));
    }

    if (entry.role === 'assistant' && selectedRun && entry.id && selectedRun.chatMessageId === entry.id) {
      item.appendChild(renderRunReviewBubble(selectedRun));
    }

    if (showThinking && streamingThought) {
      var thoughtBlock = renderStreamingThought(streamingThought);
      if (thoughtBlock) {
        item.appendChild(thoughtBlock);
      }
    }

    if (showThinking) {
      item.appendChild(renderThinkingIndicator(Boolean(entry.content)));
    }

    return item;
  }

  function renderTranscript(entries, busy, selectedMessageId, runs, selectedRun, busyAssistantMessageId, streamingThought, streamingModels) {
    var savedDisclosure = captureDisclosureState();
    transcript.innerHTML = '';
    if (!Array.isArray(entries) || entries.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No messages yet. Start a conversation with AtlasMind from this panel.';
      transcript.appendChild(empty);
      renderedEntryIds = [];
      lastRenderContext = null;
      return;
    }

    var lastAssistantIndex = findLastAssistantIndex(entries);

    var runsByMessageId = new Map();
    if (Array.isArray(runs)) {
      for (var runIndex = 0; runIndex < runs.length; runIndex += 1) {
        var run = runs[runIndex];
        if (!run || typeof run.chatMessageId !== 'string' || run.chatMessageId.length === 0) {
          continue;
        }
        if (run.chatSessionId && latestState && run.chatSessionId !== latestState.selectedSessionId) {
          continue;
        }
        var linkedRuns = runsByMessageId.get(run.chatMessageId) || [];
        linkedRuns.push(run);
        runsByMessageId.set(run.chatMessageId, linkedRuns);
      }
    }

    var sessionModels = [];
    var sessionModelsSeen = new Set();
    for (var smi = 0; smi < entries.length; smi += 1) {
      var sme = entries[smi];
      if (sme && sme.role === 'assistant' && sme.meta && typeof sme.meta.modelUsed === 'string'
          && sme.meta.modelUsed !== 'multiple routed models' && sme.meta.modelUsed.length > 0
          && !sessionModelsSeen.has(sme.meta.modelUsed)) {
        sessionModelsSeen.add(sme.meta.modelUsed);
        sessionModels.push(sme.meta.modelUsed);
      }
    }

    var ctx = {
      busy: busy,
      busyAssistantMessageId: busyAssistantMessageId,
      lastAssistantIndex: lastAssistantIndex,
      selectedMessageId: selectedMessageId,
      streamingModels: streamingModels,
      streamingThought: streamingThought,
      runsByMessageId: runsByMessageId,
      sessionModels: sessionModels,
      selectedRun: selectedRun,
    };
    lastRenderContext = ctx;
    renderedEntryIds = entries.map(function (item) { return item && item.id ? item.id : ''; });
    entries.forEach(function (entry, index) {
      transcript.appendChild(buildMessageElement(entry, index, ctx));
    });

    restoreDisclosureState(savedDisclosure);

    if (selectedMessageId) {
      var selected = transcript.querySelector('[data-entry-id="' + cssEscape(selectedMessageId) + '"]');
      if (selected && typeof selected.scrollIntoView === 'function') {
        selected.scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      }
    }
    maybeScrollTranscriptToBottom();
  }

  function renderAssistantFooter(entry, linkedRuns, selectedRun) {
    var footer = document.createElement('div');
    footer.className = 'assistant-footer';

    var metaStack = document.createElement('div');
    metaStack.className = 'assistant-meta-stack';
    var hasMeta = false;

    if (entry.meta && entry.meta.thoughtSummary) {
      var thoughtSummary = renderThoughtSummary(entry.meta.thoughtSummary);
      thoughtSummary.classList.add('assistant-footer-thought');
      metaStack.appendChild(thoughtSummary);
      hasMeta = true;
    }

    if (entry.meta && Array.isArray(entry.meta.timelineNotes) && entry.meta.timelineNotes.length > 0) {
      metaStack.appendChild(renderTimelineNotes(entry.meta.timelineNotes));
      hasMeta = true;
    }

    // Composed on the host; shown as text, outside the collapsed work log,
    // because it says what the next write will do.
    if (entry.meta && typeof entry.meta.untrustedContentNote === 'string' && entry.meta.untrustedContentNote) {
      var untrustedNote = document.createElement('div');
      untrustedNote.className = 'assistant-untrusted-note';
      untrustedNote.setAttribute('role', 'note');
      untrustedNote.textContent = entry.meta.untrustedContentNote;
      metaStack.appendChild(untrustedNote);
      hasMeta = true;
    }

    if (hasMeta) {
      footer.appendChild(metaStack);
    }

    var utilityRow = document.createElement('div');
    utilityRow.className = 'assistant-utility-row';
    var hasUtility = false;

    if (entry.id) {
      utilityRow.appendChild(renderAssistantActions(entry));
      hasUtility = true;
    }

    if (Array.isArray(linkedRuns) && linkedRuns.length > 0) {
      utilityRow.appendChild(renderRunReviewLinks(linkedRuns, selectedRun));
      hasUtility = true;
    }

    if (hasUtility) {
      footer.appendChild(utilityRow);
    }

    return footer;
  }

  function renderRunReviewLinks(linkedRuns, selectedRun) {
    var wrapper = document.createElement('div');
    wrapper.className = 'run-review-link-row';
    for (var index = 0; index < linkedRuns.length; index += 1) {
      var run = linkedRuns[index];
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'run-review-link' + (selectedRun && selectedRun.id === run.id ? ' active' : '');
      button.textContent = selectedRun && selectedRun.id === run.id
        ? 'Autonomous review open'
        : (run.pendingReviewCount > 0
          ? 'Open autonomous review (' + run.pendingReviewCount + ' pending)'
          : 'Open autonomous review');
      button.addEventListener('click', function (selectedRunId) {
        return function () {
          vscode.postMessage({ type: 'openProjectRun', payload: selectedRunId });
        };
      }(run.id));
      wrapper.appendChild(button);
    }
    return wrapper;
  }

  function renderTimelineNotes(notes) {
    var wrapper = document.createElement('details');
    wrapper.className = 'assistant-timeline-notes transcript-disclosure';

    var summary = createDisclosureSummary('Work log', buildTimelinePreview(notes));
    wrapper.appendChild(summary);

    var body = document.createElement('div');
    body.className = 'transcript-disclosure-body';

    var list = document.createElement('ul');
    list.className = 'assistant-timeline-list';
    for (var index = 0; index < notes.length; index += 1) {
      var item = document.createElement('li');
      var note = notes[index] || {};

      if (note.label) {
        var label = document.createElement('span');
        label.className = 'assistant-timeline-inline-label';
        label.textContent = note.label + ': ';
        item.appendChild(label);
      }

      item.appendChild(document.createTextNode(note.summary || ''));

      if (note.tone === 'warning') {
        item.classList.add('warning');
      }
      list.appendChild(item);
    }
    body.appendChild(list);
    wrapper.appendChild(body);
    return wrapper;
  }

  function buildTimelinePreview(notes) {
    if (!Array.isArray(notes) || notes.length === 0) {
      return 'No work-log entries';
    }
    var latest = notes[notes.length - 1] || {};
    var latestSummary = latest.summary || latest.label || '';
    var count = notes.length === 1 ? '1 update' : (notes.length + ' updates');
    return count + ' - ' + truncateText(latestSummary, 64);
  }

  function createDisclosureSummary(title, preview, accessory) {
    var summary = document.createElement('summary');
    summary.className = 'transcript-disclosure-summary';

    var heading = document.createElement('div');
    heading.className = 'transcript-disclosure-heading';

    var titleNode = document.createElement('span');
    titleNode.className = 'transcript-disclosure-title';
    titleNode.textContent = title;
    heading.appendChild(titleNode);

    if (preview) {
      var previewNode = document.createElement('span');
      previewNode.className = 'transcript-disclosure-preview';
      previewNode.textContent = preview;
      heading.appendChild(previewNode);
    }

    summary.appendChild(heading);
    if (accessory) {
      summary.appendChild(accessory);
    }
    return summary;
  }

  function truncateText(value, maxLength) {
    var normalized = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    if (!normalized) {
      return '';
    }
    if (normalized.length <= maxLength) {
      return normalized;
    }
    return normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd() + '\u2026';
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(value);
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function renderAssistantActions(entry) {
    var actions = document.createElement('div');
    actions.className = 'chat-message-actions';

    if (entry.meta && entry.meta.projectRunProposal && entry.meta.projectRunProposal.status === 'pending') {
      actions.appendChild(renderProjectRunProposalCard(entry.id, entry.meta.projectRunProposal));
    }

    if (entry.meta && entry.meta.iterationLimitHit) {
      actions.appendChild(renderIterationLimitActions(entry.id, entry.meta));
    }

    // Quick-reply pills — immediate-submit, shown when response ends with a question.
    // Rendered above the toggle+proceed controls so the one-tap path is most prominent.
    if (entry.meta && Array.isArray(entry.meta.quickReplies) && entry.meta.quickReplies.length > 0) {
      actions.appendChild(renderQuickReplyButtons(entry.meta.quickReplies, entry.meta.followupQuestion));
    }

    // Third-party tools Resource Discovery found for a capability nothing installed had.
    // The button posts only the identifier; the host resolves it against its own search
    // results and asks for confirmation before anything is added.
    if (entry.meta && Array.isArray(entry.meta.discoveredResources) && entry.meta.discoveredResources.length > 0) {
      actions.appendChild(renderDiscoveredResourceButtons(entry.meta.discoveredResources));
    }

    // Installed tools this agent may not use, with one chip per scope. The chip
    // posts the reply id, the key and the scope; the host checks the key was
    // offered on this reply and confirms anything wider than this chat.
    if (entry.meta && Array.isArray(entry.meta.toolGrantSuggestions) && entry.meta.toolGrantSuggestions.length > 0) {
      actions.appendChild(renderToolGrantOffers(entry.id, entry.meta.toolGrantSuggestions));
    }

    if (entry.meta && entry.meta.followupQuestion && Array.isArray(entry.meta.suggestedFollowups) && entry.meta.suggestedFollowups.length > 0) {
      actions.appendChild(renderAssistantFollowupControls(entry.id, entry.meta.followupQuestion, entry.meta.suggestedFollowups));
    }

    // Composer-prefill chips — clicking one drops an answer template into the input so the user
    // can resolve an open question inline (used by the roadmap-status reply).
    if (entry.meta && Array.isArray(entry.meta.composerPrefills) && entry.meta.composerPrefills.length > 0) {
      actions.appendChild(renderComposerPrefillButtons(entry.meta.composerPrefills));
    }

    var currentVote = entry.meta && entry.meta.userVote ? entry.meta.userVote : undefined;
    actions.appendChild(createVoteButton(entry.id, 'up', currentVote === 'up'));
    actions.appendChild(createVoteButton(entry.id, 'down', currentVote === 'down'));
    // Beside the thumbs, because it is the same judgement one step further on:
    // this answer was not good enough, try again.
    actions.appendChild(createRegenerateButton(entry.id));
    // Offered only when this turn actually has a snapshot: a control that
    // reports "nothing to restore" when clicked is worse than no control.
    var taskId = entry.meta && typeof entry.meta.taskId === 'string' ? entry.meta.taskId : undefined;
    var restorable = taskId && latestState && Array.isArray(latestState.checkpointTaskIds)
      && latestState.checkpointTaskIds.indexOf(taskId) !== -1;
    if (restorable) {
      actions.appendChild(createRestoreButton(entry.id));
    }
    actions.appendChild(createDeleteButton(entry.id));
    return actions;
  }

  function renderProjectRunProposalCard(entryId, proposal) {
    var card = document.createElement('section');
    card.className = 'project-run-proposal-card';
    card.setAttribute('aria-label', 'Proposed autonomous project run');

    var title = document.createElement('p');
    title.className = 'project-run-proposal-title';
    title.textContent = 'Ready for an autonomous run';
    card.appendChild(title);

    var goal = document.createElement('p');
    goal.className = 'project-run-proposal-goal';
    goal.textContent = truncateText(proposal.goal, 280);
    card.appendChild(goal);

    var actions = document.createElement('div');
    actions.className = 'project-run-proposal-actions';
    [
      { id: 'start', label: 'Start run', className: 'primary' },
      { id: 'save', label: 'Save for later', className: '' },
      { id: 'cancel', label: 'Cancel', className: '' },
    ].forEach(function (option) {
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = option.label;
      if (option.className) {
        button.classList.add(option.className);
      }
      button.addEventListener('click', function () {
        card.querySelectorAll('button').forEach(function (candidate) { candidate.disabled = true; });
        vscode.postMessage({
          type: 'resolveProjectRunProposal',
          payload: { entryId: entryId, decision: option.id },
        });
      });
      actions.appendChild(button);
    });
    card.appendChild(actions);
    return card;
  }

  /**
   * Render immediate-submit pill buttons for yes/no and A/B quick replies.
   * Clicking a pill submits the prompt directly without a "Proceed" step.
   */
  function renderDiscoveredResourceButtons(resources) {
    var wrapper = document.createElement('div');
    wrapper.className = 'quick-reply-buttons discovered-resources';
    wrapper.setAttribute('aria-label', 'Third-party tools found by Resource Discovery');
    for (var i = 0; i < resources.length && i < 5; i += 1) {
      var resource = resources[i];
      if (!resource || typeof resource.identifier !== 'string' || typeof resource.displayName !== 'string') {
        continue;
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quick-reply-btn';
      btn.textContent = 'Review & install: ' + resource.displayName;
      btn.title = resource.displayName + ' via ' + String(resource.sourceName || 'a finder')
        + '. You confirm before anything is added; relevance is not a trust rating.';
      btn.addEventListener('click', (function (identifier) {
        return function () {
          vscode.postMessage({ type: 'installDiscoveredResource', payload: { identifier: identifier } });
        };
      }(resource.identifier)));
      wrapper.appendChild(btn);
    }
    return wrapper;
  }

  var TOOL_GRANT_SCOPES = [
    { scope: 'session', label: 'This chat', title: 'Only this conversation, until VS Code reloads.' },
    { scope: 'project', label: 'This project', title: 'This workspace. Stored for you on this machine, not in the repository. You confirm first.' },
    { scope: 'global', label: 'All projects', title: 'Every workspace you open. You confirm first.' },
  ];

  function describeGrantedScopes(scopes) {
    var names = { session: 'this chat', project: 'this project', global: 'all projects' };
    return scopes.map(function (scope) { return names[scope] || scope; }).join(', ');
  }

  function renderToolGrantOffers(entryId, suggestions) {
    var wrapper = document.createElement('div');
    wrapper.className = 'tool-grant-offers';
    wrapper.setAttribute('aria-label', 'Installed tools this reply could have used');
    var grantedByKey = (latestState && latestState.toolGrantScopes) || {};
    for (var i = 0; i < suggestions.length && i < 3; i += 1) {
      var suggestion = suggestions[i];
      if (!suggestion || typeof suggestion.key !== 'string' || typeof suggestion.label !== 'string') {
        continue;
      }
      var granted = Array.isArray(grantedByKey[suggestion.key]) ? grantedByKey[suggestion.key] : [];
      var row = document.createElement('div');
      row.className = 'tool-grant-offer' + (granted.length > 0 ? ' is-granted' : '');

      var text = document.createElement('span');
      text.className = 'tool-grant-text';
      var tools = Array.isArray(suggestion.matchedTools) && suggestion.matchedTools.length > 0
        ? ' (' + suggestion.matchedTools.join(', ') + ')'
        : '';
      if (granted.length > 0) {
        text.textContent = '✓ ' + suggestion.label + ' is enabled for ' + describeGrantedScopes(granted) + '. Ask again to use it.';
      } else if (suggestion.kind === 'mcp-server') {
        text.textContent = suggestion.label + ' is connected but not enabled for chat' + tools + '. Enable for:';
      } else if (suggestion.switchedOff) {
        text.textContent = suggestion.label + ' is switched off. Enable for:';
      } else {
        text.textContent = suggestion.label + ' is installed but not available to this agent. Enable for:';
      }
      row.appendChild(text);

      var chips = document.createElement('span');
      chips.className = 'quick-reply-buttons tool-grant-chips';
      for (var j = 0; j < TOOL_GRANT_SCOPES.length; j += 1) {
        var option = TOOL_GRANT_SCOPES[j];
        if (granted.indexOf(option.scope) >= 0) {
          continue;
        }
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'quick-reply-btn tool-grant-chip';
        btn.textContent = option.label;
        btn.title = option.title + ' Every call still goes through tool approval.';
        btn.addEventListener('click', (function (key, scope) {
          return function () {
            vscode.postMessage({ type: 'grantToolAccess', payload: { entryId: entryId, key: key, scope: scope } });
          };
        }(suggestion.key, option.scope)));
        chips.appendChild(btn);
      }
      if (chips.childNodes.length > 0) {
        row.appendChild(chips);
      }
      wrapper.appendChild(row);
    }
    return wrapper;
  }

  function renderQuickReplyButtons(quickReplies, followupQuestion) {
    var wrapper = document.createElement('div');
    wrapper.className = 'quick-reply-buttons';
    if (followupQuestion) {
      wrapper.title = followupQuestion;
      wrapper.setAttribute('aria-label', followupQuestion);
    }

    for (var i = 0; i < quickReplies.length; i += 1) {
      var reply = quickReplies[i];
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quick-reply-btn';
      btn.textContent = reply.label;
      btn.title = reply.description || reply.prompt;
      btn.setAttribute('aria-label', reply.label);
      btn.addEventListener('click', (function (prompt) {
        return function () {
          vscode.postMessage({ type: 'submitPrompt', payload: { prompt: prompt, mode: 'send' } });
          scheduleComposerFocusRestore({ force: true });
        };
      }(reply.prompt)));
      wrapper.appendChild(btn);
    }

    return wrapper;
  }

  /**
   * Render chips that pre-fill (not submit) the composer. Each chip seeds an answer template so
   * the user can finish typing and send — used to pose open roadmap questions answerably in chat.
   */
  function renderComposerPrefillButtons(prefills) {
    var wrapper = document.createElement('div');
    wrapper.className = 'quick-reply-buttons';
    wrapper.setAttribute('aria-label', 'Answer an open question');

    for (var i = 0; i < prefills.length; i += 1) {
      var prefill = prefills[i];
      if (!prefill || typeof prefill.template !== 'string' || prefill.template.length === 0) {
        continue;
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quick-reply-btn';
      btn.textContent = prefill.label || prefill.template;
      btn.title = prefill.description || ('Start your answer: ' + prefill.template);
      btn.setAttribute('aria-label', prefill.description || prefill.label || prefill.template);
      btn.addEventListener('click', (function (template, cursorOffset) {
        return function () {
          prefillComposerWith(template, cursorOffset);
        };
      }(prefill.template, prefill.cursorOffset)));
      wrapper.appendChild(btn);
    }

    return wrapper;
  }

  function prefillComposerWith(template, cursorOffset) {
    if (!promptInput || promptInput.disabled) {
      return;
    }
    promptInput.value = template;
    promptInput.focus();
    if (typeof promptInput.setSelectionRange === 'function') {
      var caret = typeof cursorOffset === 'number' && cursorOffset >= 0 && cursorOffset <= promptInput.value.length
        ? cursorOffset
        : promptInput.value.length;
      promptInput.setSelectionRange(caret, caret);
    }
    promptInput.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function renderMessageDeleteRow(entryId, entry) {
    var row = document.createElement('div');
    row.className = 'assistant-utility-row';
    var actions = document.createElement('div');
    actions.className = 'chat-message-actions';
    if (entry) {
      actions.appendChild(createEditButton(entry));
    }
    actions.appendChild(createDeleteButton(entryId));
    row.appendChild(actions);
    return row;
  }

  /**
   * Edit one of your own messages and run it again.
   *
   * Edited in place in the bubble rather than in the composer: the composer may
   * already hold something you were part-way through typing, and taking it over
   * to correct an older message would lose that.
   */
  function createEditButton(entry) {
    var button = document.createElement('button');
    button.className = 'vote-btn';
    button.type = 'button';
    button.setAttribute('aria-label', 'Edit and re-run this message');
    button.title = 'Edit and re-run this message';
    button.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 2.5l2 2L6 12l-2.5.5L4 10z"/></svg>';
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      beginMessageEdit(entry);
    });
    return button;
  }

  function beginMessageEdit(entry) {
    var bubble = transcript.querySelector('[data-entry-id="' + cssEscape(entry.id) + '"]');
    var content = bubble ? bubble.querySelector('.chat-content') : null;
    if (!content || content.querySelector('.message-edit-input')) {
      return;
    }

    var editor = document.createElement('textarea');
    editor.className = 'message-edit-input';
    editor.value = entry.content || '';
    editor.rows = Math.min(10, Math.max(2, String(entry.content || '').split(String.fromCharCode(10)).length));
    editor.setAttribute('aria-label', 'Edit your message');

    var hint = document.createElement('div');
    hint.className = 'message-edit-hint';
    hint.textContent = 'Enter to re-run · Escape to cancel';

    content.textContent = '';
    content.appendChild(editor);
    content.appendChild(hint);
    editor.focus();
    editor.setSelectionRange(editor.value.length, editor.value.length);

    var settled = false;
    function finish(commit) {
      if (settled) { return; }
      settled = true;
      var next = editor.value.trim();
      if (commit && next.length > 0) {
        vscode.postMessage({ type: 'editMessage', payload: { entryId: entry.id, content: next } });
      } else {
        // Redraw from state rather than restoring by hand: the transcript is the
        // host's, and reconstructing it here is how the two drift.
        renderTranscriptFromLatestState();
      }
    }

    editor.addEventListener('keydown', function (event) {
      event.stopPropagation();
      if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    });
  }

  /** Put the files back as they were before this turn. Files only. */
  function createRestoreButton(entryId) {
    var button = document.createElement('button');
    button.className = 'vote-btn';
    button.type = 'button';
    button.setAttribute('aria-label', 'Restore files from before this turn');
    button.title = 'Restore files from before this turn (the conversation is left as it is)';
    button.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a5 5 0 1 0 1.6-3.7"/><polyline points="3 2 3 5 6 5"/></svg>';
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      vscode.postMessage({ type: 'restoreCheckpoint', payload: { entryId: entryId } });
    });
    return button;
  }

  /** Ask for a different answer to the same question. */
  function createRegenerateButton(entryId) {
    var button = document.createElement('button');
    button.className = 'vote-btn';
    button.type = 'button';
    button.setAttribute('aria-label', 'Generate a new reply');
    button.title = 'Generate a new reply';
    button.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7"/><polyline points="13 2 13 5 10 5"/></svg>';
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      vscode.postMessage({ type: 'regenerateMessage', payload: { entryId: entryId } });
    });
    return button;
  }

  function renderIterationLimitActions(entryId, meta) {
    var wrapper = document.createElement('section');
    wrapper.className = 'iteration-limit-actions';
    wrapper.setAttribute('aria-label', 'Execution limit recovery');

    var suggestedIter = meta && typeof meta.suggestedIterationLimit === 'number' ? meta.suggestedIterationLimit : null;
    var suggestedCalls = meta && typeof meta.suggestedToolCallsPerTurnLimit === 'number' ? meta.suggestedToolCallsPerTurnLimit : null;
    var suggestedLabel = suggestedIter !== null
      ? suggestedIter + ' tool iterations'
      : suggestedCalls !== null
        ? suggestedCalls + ' tool calls per turn'
        : 'a higher execution limit';

    var question = document.createElement('p');
    question.className = 'iteration-limit-question';
    question.textContent = 'This run reached its safety limit. Use ' + suggestedLabel + ' for this run only, save it permanently, or keep the partial result?';
    wrapper.appendChild(question);

    var actionRow = document.createElement('div');
    actionRow.className = 'iteration-limit-chip-row';

    function lockAndPost(message) {
      wrapper.querySelectorAll('button').forEach(function (button) { button.disabled = true; });
      vscode.postMessage(message);
    }

    if (suggestedIter !== null) {
      var raiseTempBtn = document.createElement('button');
      raiseTempBtn.type = 'button';
      raiseTempBtn.className = 'iteration-limit-raise-temp';
      raiseTempBtn.textContent = 'Use ' + suggestedIter + ' this run';
      raiseTempBtn.title = 'Use ' + suggestedIter + ' iterations for this run only, then restore the current setting';
      raiseTempBtn.addEventListener('click', function () {
        lockAndPost({ type: 'raiseIterationLimitTemporary', payload: { entryId: entryId, value: suggestedIter } });
      });

      var raisePermBtn = document.createElement('button');
      raisePermBtn.type = 'button';
      raisePermBtn.className = 'iteration-limit-raise-perm';
      raisePermBtn.textContent = 'Always use ' + suggestedIter;
      raisePermBtn.title = 'Save ' + suggestedIter + ' as the new maxToolIterations setting and resume';
      raisePermBtn.addEventListener('click', function () {
        lockAndPost({ type: 'raiseIterationLimitPermanent', payload: { entryId: entryId, value: suggestedIter } });
      });

      actionRow.appendChild(raiseTempBtn);
      actionRow.appendChild(raisePermBtn);
    }

    if (suggestedCalls !== null) {
      var raiseCallsTempBtn = document.createElement('button');
      raiseCallsTempBtn.type = 'button';
      raiseCallsTempBtn.className = 'iteration-limit-raise-temp';
      raiseCallsTempBtn.textContent = 'Use ' + suggestedCalls + '/turn this run';
      raiseCallsTempBtn.title = 'Use ' + suggestedCalls + ' tool calls per turn for this run only, then restore the current setting';
      raiseCallsTempBtn.addEventListener('click', function () {
        lockAndPost({ type: 'raiseToolCallsPerTurnLimitTemporary', payload: { entryId: entryId, value: suggestedCalls } });
      });

      var raiseCallsPermBtn = document.createElement('button');
      raiseCallsPermBtn.type = 'button';
      raiseCallsPermBtn.className = 'iteration-limit-raise-perm';
      raiseCallsPermBtn.textContent = 'Always use ' + suggestedCalls + '/turn';
      raiseCallsPermBtn.title = 'Save ' + suggestedCalls + ' as the new maxToolCallsPerTurn setting and resume';
      raiseCallsPermBtn.addEventListener('click', function () {
        lockAndPost({ type: 'raiseToolCallsPerTurnLimitPermanent', payload: { entryId: entryId, value: suggestedCalls } });
      });

      actionRow.appendChild(raiseCallsTempBtn);
      actionRow.appendChild(raiseCallsPermBtn);
    }

    // Continue at the current limit. The host handler and the validated protocol
    // member for this both existed; only this button was missing, so the
    // fallback copy telling the operator to "select Continue" named a control
    // that was never drawn. The one path out of a pause that needs no setting
    // change was reachable only by typing "Proceed".
    var continueBtn = document.createElement('button');
    continueBtn.type = 'button';
    continueBtn.className = 'iteration-limit-continue';
    continueBtn.textContent = 'Continue';
    continueBtn.title = 'Keep going with the current limit';
    continueBtn.addEventListener('click', function () {
      lockAndPost({ type: 'continueExecution', payload: { entryId: entryId } });
    });

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'iteration-limit-cancel';
    cancelBtn.textContent = 'Keep partial result';
    cancelBtn.title = 'Cancel the retry and keep the partial result';
    cancelBtn.addEventListener('click', function () {
      lockAndPost({ type: 'cancelExecution', payload: { entryId: entryId } });
    });

    actionRow.appendChild(continueBtn);
    actionRow.appendChild(cancelBtn);
    wrapper.appendChild(actionRow);
    return wrapper;
  }

  function renderAssistantFollowupControls(entryId, question, followups) {
    var wrapper = document.createElement('div');
    wrapper.className = 'assistant-followup-controls';
    wrapper.title = question || 'Choose how AtlasMind should continue';
    wrapper.setAttribute('aria-label', question || 'Choose how AtlasMind should continue');

    var selectedIndex = Number.isInteger(assistantFollowupSelections[entryId])
      ? assistantFollowupSelections[entryId]
      : (followups.length === 1 ? 0 : -1);

    if (selectedIndex >= 0 && !followups[selectedIndex]) {
      selectedIndex = followups.length === 1 ? 0 : -1;
    }

    if (selectedIndex >= 0) {
      assistantFollowupSelections[entryId] = selectedIndex;
    }

    var optionButtons = [];
    var proceed = document.createElement('button');
    proceed.type = 'button';
    proceed.className = 'assistant-followup-proceed';
    proceed.textContent = 'Proceed';

    function syncSelectionUi() {
      for (var buttonIndex = 0; buttonIndex < optionButtons.length; buttonIndex += 1) {
        var optionButton = optionButtons[buttonIndex];
        var isActive = buttonIndex === selectedIndex;
        optionButton.classList.toggle('active', isActive);
        optionButton.setAttribute('aria-pressed', String(isActive));
      }
      proceed.disabled = selectedIndex < 0 || !followups[selectedIndex];
      proceed.title = selectedIndex >= 0 && followups[selectedIndex]
        ? 'Proceed with ' + followups[selectedIndex].label
        : 'Select an option first';
    }

    for (var i = 0; i < followups.length; i += 1) {
      var followup = followups[i];
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'assistant-followup-toggle';
      button.textContent = followup.label;
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', function (optionIndex) {
        return function () {
          selectedIndex = selectedIndex === optionIndex ? -1 : optionIndex;
          if (selectedIndex >= 0) {
            assistantFollowupSelections[entryId] = selectedIndex;
          } else {
            delete assistantFollowupSelections[entryId];
          }
          persistUiState();
          syncSelectionUi();
          scheduleComposerFocusRestore({ force: true });
        };
      }(i));
      optionButtons.push(button);
      wrapper.appendChild(button);
    }

    proceed.addEventListener('click', function () {
      var selectedFollowup = selectedIndex >= 0 ? followups[selectedIndex] : undefined;
      if (!selectedFollowup) {
        return;
      }
      vscode.postMessage({
        type: 'submitPrompt',
        payload: {
          prompt: selectedFollowup.prompt,
          mode: selectedFollowup.mode || 'send',
        },
      });
      scheduleComposerFocusRestore({ force: true });
    });

    wrapper.appendChild(proceed);
    syncSelectionUi();
    return wrapper;
  }

  function renderMarkdownContent(container, value) {
    container.innerHTML = '';
    var markdown = typeof value === 'string' ? value : '';
    if (!markdown) {
      return;
    }

    var normalized = markdown.replace(/\r\n/g, '\n');
    var blocks = parseMarkdownBlocks(normalized);
    var groups = groupBlocksByPriority(blocks);
    for (var index = 0; index < groups.length; index += 1) {
      var group = groups[index];
      if (group.type === 'aux') {
        container.appendChild(renderAuxiliarySection(group.title, group.blocks));
        continue;
      }

      for (var blockIndex = 0; blockIndex < group.blocks.length; blockIndex += 1) {
        var block = group.blocks[blockIndex];
        if (block.type === 'code') {
          container.appendChild(renderCodeFence(block.value));
          continue;
        }

        var text = block.value.trim();
        if (!text) {
          continue;
        }
        renderStructuredTextBlock(container, text);
      }
    }
  }

  function getHeadingInfo(text) {
    var match = /^(#{1,6})\s+([^\n]+)$/.exec(String(text || '').trim());
    return match ? { level: match[1].length, title: match[2].trim() } : undefined;
  }

  function isAuxiliaryHeading(text) {
    var normalized = String(text || '').replace(/^#{1,6}\s+/, '').trim().toLowerCase();
    return /^(changed files?|execution summary|workspace impact|supporting details?|verification(?: evidence| notes| summary)?|references?|actions?|related (?:resources|artifacts|actions)|logs?|cost summary|artifacts?|run metadata|file impact|diagnostics?|outstanding(?: roadmap)? items?)$/.test(normalized);
  }

  function isUtilityLine(text) {
    var normalized = String(text || '').trim();
    if (!normalized) {
      return false;
    }
    return /^status:/i.test(normalized)
      || /^_subtask file impact:/i.test(normalized)
      || /^\[reference:/i.test(normalized)
      || /^\[action available:/i.test(normalized)
      || /^project run summary saved to /i.test(normalized)
      || /^\*?\d+\s+subtask\(s\)\s*[·-]/i.test(normalized);
  }

  function isUtilityOnlyBlock(text) {
    var lines = String(text || '').split('\n').map(function (line) {
      return line.trim();
    }).filter(function (line) {
      return line.length > 0;
    });
    return lines.length > 0 && lines.every(isUtilityLine);
  }

  function inferAuxiliaryTitle(text) {
    var normalized = String(text || '');
    if (/^\[reference:/im.test(normalized) || /^\[action available:/im.test(normalized) || /^project run summary saved to /im.test(normalized)) {
      return 'References & actions';
    }
    if (/^status:/im.test(normalized) || /^_subtask file impact:/im.test(normalized)) {
      return 'Execution notes';
    }
    if (/subtask\(s\)/i.test(normalized)) {
      return 'Execution summary';
    }
    return 'Supporting details';
  }

  function trimLeadingHeading(text) {
    return String(text || '').replace(/^#{1,6}\s+[^\n]+\n*/, '').trim();
  }

  function buildAuxiliaryPreview(blocks) {
    var parts = [];
    for (var index = 0; index < blocks.length; index += 1) {
      var block = blocks[index];
      if (!block || typeof block.value !== 'string') {
        continue;
      }
      var candidate = block.type === 'code' ? 'Code sample' : trimLeadingHeading(block.value);
      if (!candidate) {
        continue;
      }
      parts.push(candidate.replace(/\[(Reference|Action available):\s*/gi, '').replace(/\]$/g, ''));
    }
    return truncateText(parts.join(' '), 90);
  }

  function groupBlocksByPriority(blocks) {
    var groups = [];
    var normalBlocks = [];

    function flushNormal() {
      if (normalBlocks.length === 0) {
        return;
      }
      groups.push({ type: 'normal', blocks: normalBlocks.slice() });
      normalBlocks = [];
    }

    for (var index = 0; index < blocks.length; index += 1) {
      var block = blocks[index];
      var text = block && block.type === 'text' ? String(block.value || '').trim() : '';
      var heading = text ? getHeadingInfo(text) : undefined;

      if (heading && isAuxiliaryHeading(heading.title)) {
        flushNormal();
        var sectionBlocks = [block];
        while (index + 1 < blocks.length) {
          var nextBlock = blocks[index + 1];
          if (nextBlock && nextBlock.type === 'text') {
            var nextHeading = getHeadingInfo(String(nextBlock.value || '').trim());
            if (nextHeading && nextHeading.level <= heading.level) {
              break;
            }
          }
          index += 1;
          sectionBlocks.push(blocks[index]);
        }
        groups.push({ type: 'aux', title: heading.title, blocks: sectionBlocks });
        continue;
      }

      if (text && isUtilityOnlyBlock(text)) {
        flushNormal();
        var utilityBlocks = [block];
        var utilityTitle = inferAuxiliaryTitle(text);
        while (index + 1 < blocks.length) {
          var nextUtilityBlock = blocks[index + 1];
          if (!nextUtilityBlock || nextUtilityBlock.type !== 'text') {
            break;
          }
          var nextUtilityText = String(nextUtilityBlock.value || '').trim();
          if (!isUtilityOnlyBlock(nextUtilityText)) {
            break;
          }
          index += 1;
          utilityBlocks.push(blocks[index]);
        }
        groups.push({ type: 'aux', title: utilityTitle, blocks: utilityBlocks });
        continue;
      }

      normalBlocks.push(block);
    }

    flushNormal();
    return groups;
  }

  function renderAuxiliarySection(title, blocks) {
    var details = document.createElement('details');
    details.className = 'transcript-disclosure auxiliary-section';

    var summary = createDisclosureSummary(title || 'Supporting details', buildAuxiliaryPreview(blocks));
    details.appendChild(summary);

    var body = document.createElement('div');
    body.className = 'transcript-disclosure-body';

    for (var index = 0; index < blocks.length; index += 1) {
      var block = blocks[index];
      if (!block) {
        continue;
      }
      if (block.type === 'code') {
        body.appendChild(renderCodeFence(block.value));
        continue;
      }

      var text = String(block.value || '').trim();
      if (!text) {
        continue;
      }

      var trimmed = index === 0 ? trimLeadingHeading(text) : text;
      if (!trimmed) {
        continue;
      }

      if (isUtilityOnlyBlock(trimmed)) {
        body.appendChild(renderUtilityBlock(trimmed));
        continue;
      }

      renderStructuredTextBlock(body, trimmed);
    }

    details.appendChild(body);
    return details;
  }

  function renderUtilityBlock(text) {
    var wrapper = document.createElement('div');
    wrapper.className = 'chat-utility-block';

    var list = document.createElement('ul');
    list.className = 'chat-utility-list';

    var lines = String(text || '').split('\n').map(function (line) {
      return line.trim();
    }).filter(function (line) {
      return line.length > 0;
    });

    for (var index = 0; index < lines.length; index += 1) {
      var item = document.createElement('li');
      item.className = 'chat-utility-item';
      appendInlineMarkdown(item, lines[index].replace(/^\[|\]$/g, ''));
      list.appendChild(item);
    }

    wrapper.appendChild(list);
    return wrapper;
  }

  function renderStructuredTextBlock(container, text) {
    var lines = text.split('\n');
    var paragraphLines = [];

    function flushParagraph() {
      if (paragraphLines.length === 0) {
        return;
      }
      container.appendChild(renderParagraph(paragraphLines.join('\n')));
      paragraphLines = [];
    }

    for (var index = 0; index < lines.length; index += 1) {
      var line = lines[index];
      var trimmed = line.trim();

      if (!trimmed) {
        flushParagraph();
        continue;
      }

      if (/^#{1,6}\s+/.test(trimmed)) {
        flushParagraph();
        container.appendChild(renderHeading(trimmed));
        continue;
      }

      if (/^---+$/.test(trimmed)) {
        flushParagraph();
        container.appendChild(document.createElement('hr'));
        continue;
      }

      if (/^_Thinking:.*_$/.test(trimmed)) {
        flushParagraph();
        container.appendChild(renderThinkingNote(trimmed));
        continue;
      }

      if (/^>\s?/.test(trimmed)) {
        flushParagraph();
        var quoteLines = [trimmed];
        while (index + 1 < lines.length && /^>\s?/.test(lines[index + 1].trim())) {
          index += 1;
          quoteLines.push(lines[index].trim());
        }
        container.appendChild(renderBlockquote(quoteLines.join('\n')));
        continue;
      }

      if (isTableBlock(lines.slice(index).join('\n'))) {
        flushParagraph();
        var tableLines = [line];
        while (index + 1 < lines.length) {
          var nextTableLine = lines[index + 1];
          if (!nextTableLine.trim() || !nextTableLine.includes('|')) {
            break;
          }
          index += 1;
          tableLines.push(nextTableLine);
        }
        container.appendChild(renderTable(tableLines.join('\n')));
        continue;
      }

      if (/^[-*]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
        flushParagraph();
        var ordered = /^\d+\.\s+/.test(trimmed);
        var listLines = [trimmed];
        while (index + 1 < lines.length) {
          var nextTrimmed = lines[index + 1].trim();
          if (!nextTrimmed) {
            break;
          }
          if ((ordered && /^\d+\.\s+/.test(nextTrimmed)) || (!ordered && /^[-*]\s+/.test(nextTrimmed))) {
            index += 1;
            listLines.push(nextTrimmed);
            continue;
          }
          break;
        }
        container.appendChild(renderList(listLines.join('\n')));
        continue;
      }

      paragraphLines.push(line);
    }

    flushParagraph();
  }

  function parseMarkdownBlocks(markdown) {
    var blocks = [];
    var paragraphLines = [];
    var codeLines = [];
    var inCodeFence = false;
    var lines = markdown.split('\n');

    function flushParagraph() {
      if (paragraphLines.length === 0) {
        return;
      }
      blocks.push({ type: 'text', value: paragraphLines.join('\n') });
      paragraphLines = [];
    }

    for (var index = 0; index < lines.length; index += 1) {
      var line = lines[index];
      var trimmed = line.trim();

      if (inCodeFence) {
        codeLines.push(line);
        if (/^```/.test(trimmed)) {
          blocks.push({ type: 'code', value: codeLines.join('\n') });
          codeLines = [];
          inCodeFence = false;
        }
        continue;
      }

      if (/^```/.test(trimmed)) {
        flushParagraph();
        inCodeFence = true;
        codeLines = [line];
        continue;
      }

      if (trimmed.length === 0) {
        flushParagraph();
        continue;
      }

      paragraphLines.push(line);
    }

    flushParagraph();

    if (codeLines.length > 0) {
      blocks.push({ type: 'code', value: codeLines.join('\n') });
    }

    return blocks;
  }

  function splitTableRow(line) {
    var normalized = String(line || '').trim();
    if (normalized.startsWith('|')) {
      normalized = normalized.slice(1);
    }
    if (normalized.endsWith('|')) {
      normalized = normalized.slice(0, -1);
    }
    return normalized.split('|').map(function (cell) {
      return cell.trim();
    });
  }

  function isTableSeparatorRow(line) {
    var cells = splitTableRow(line);
    return cells.length > 1 && cells.every(function (cell) {
      return /^:?-{3,}:?$/.test(cell);
    });
  }

  function isTableBlock(block) {
    var lines = String(block || '').split('\n').filter(function (line) {
      return line.trim().length > 0;
    });
    if (lines.length < 2 || !lines[0].includes('|') || !isTableSeparatorRow(lines[1])) {
      return false;
    }

    var headerCells = splitTableRow(lines[0]);
    var separatorCells = splitTableRow(lines[1]);
    if (headerCells.length < 2 || headerCells.length !== separatorCells.length) {
      return false;
    }

    for (var index = 2; index < lines.length; index += 1) {
      if (!lines[index].includes('|')) {
        return false;
      }
      var rowCells = splitTableRow(lines[index]);
      if (rowCells.length !== headerCells.length) {
        return false;
      }
    }

    return true;
  }

  function getTableAlignment(separator) {
    if (/^:-+:$/.test(separator)) {
      return 'center';
    }
    if (/^-+:$/.test(separator)) {
      return 'right';
    }
    return 'left';
  }

  function renderTable(block) {
    var lines = String(block || '').split('\n').filter(function (line) {
      return line.trim().length > 0;
    });
    var headerCells = splitTableRow(lines[0]);
    var alignments = splitTableRow(lines[1]).map(getTableAlignment);
    var rowLines = lines.slice(2);

    var wrapper = document.createElement('div');
    wrapper.className = 'chat-table-wrap';

    var table = document.createElement('table');
    table.className = 'chat-markdown-table';

    var thead = document.createElement('thead');
    var headerRow = document.createElement('tr');
    for (var index = 0; index < headerCells.length; index += 1) {
      var th = document.createElement('th');
      th.style.textAlign = alignments[index] || 'left';
      appendInlineMarkdown(th, headerCells[index]);
      headerRow.appendChild(th);
    }
    thead.appendChild(headerRow);
    table.appendChild(thead);

    if (rowLines.length > 0) {
      var tbody = document.createElement('tbody');
      for (var rowIndex = 0; rowIndex < rowLines.length; rowIndex += 1) {
        var row = document.createElement('tr');
        var rowCells = splitTableRow(rowLines[rowIndex]);
        for (var cellIndex = 0; cellIndex < rowCells.length; cellIndex += 1) {
          var td = document.createElement('td');
          td.style.textAlign = alignments[cellIndex] || 'left';
          appendInlineMarkdown(td, rowCells[cellIndex]);
          row.appendChild(td);
        }
        tbody.appendChild(row);
      }
      table.appendChild(tbody);
    }

    wrapper.appendChild(table);
    return wrapper;
  }

  var COPY_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
  var COPIED_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
  // Cursor-with-caret, a new document, and a diff — matching the codicon
  // vocabulary the rest of VS Code uses for these three actions.
  var INSERT_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 10 4 15 9 20"></polyline><path d="M20 4v7a4 4 0 0 1-4 4H4"></path></svg>';
  var NEWFILE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="12" y1="18" x2="12" y2="12"></line><line x1="9" y1="15" x2="15" y2="15"></line></svg>';
  var APPLY_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="3" x2="12" y2="21"></line><polyline points="6 8 3 12 6 16"></polyline><polyline points="18 8 21 12 18 16"></polyline></svg>';
  var TERMINAL_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line></svg>';


  /** Languages the vendored `common` build actually registers. */
  var HIGHLIGHT_MAX_CHARS = 50000;

  /**
   * Colour a code block without ever handing markup to the DOM.
   *
   * highlight.js returns an HTML string, and `innerHTML = hljs.highlight(...)`
   * is the ordinary way to use it. This panel does not do that: every dynamic
   * value in the transcript reaches the DOM through `textContent`, and code
   * blocks carry model output, which is the least trusted text here. So the
   * result is parsed in an inert document and rebuilt node by node, copying only
   * the `hljs-*` class names — an element the walk does not recognise
   * contributes its text and nothing else.
   *
   * Falls back to plain text whenever the highlighter is absent, the language is
   * unknown, or the block is large enough that highlighting would be felt: a
   * plain code block is a perfectly good code block.
   */
  function applySyntaxHighlight(codeEl, codeText, language) {
    var hljs = window.hljs;
    if (!hljs || !language || codeText.length > HIGHLIGHT_MAX_CHARS || !hljs.getLanguage(language)) {
      codeEl.textContent = codeText;
      return;
    }

    var html;
    try {
      html = hljs.highlight(codeText, { language: language, ignoreIllegals: true }).value;
    } catch (error) {
      codeEl.textContent = codeText;
      return;
    }

    try {
      var parsed = new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html');
      var root = parsed.body.firstChild;
      if (!root) {
        codeEl.textContent = codeText;
        return;
      }
      var rebuilt = document.createDocumentFragment();
      appendHighlightNodes(rebuilt, root.childNodes);
      // The rebuilt text must equal the source exactly. If it does not, the walk
      // lost or altered something and the plain block is the honest answer.
      var probe = document.createElement('div');
      probe.appendChild(rebuilt.cloneNode(true));
      if (probe.textContent !== codeText) {
        codeEl.textContent = codeText;
        return;
      }
      codeEl.appendChild(rebuilt);
      codeEl.classList.add('hljs');
    } catch (error) {
      codeEl.textContent = codeText;
    }
  }

  /** Copies a highlight tree into fresh elements, keeping only `hljs-*` classes. */
  function appendHighlightNodes(target, nodes) {
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (node.nodeType === 3) {
        target.appendChild(document.createTextNode(node.nodeValue || ''));
        continue;
      }
      if (node.nodeType !== 1) {
        continue;
      }
      // Only <span> survives as an element. highlight.js emits nothing else, so
      // anything different came from somewhere unexpected and is flattened to
      // its text rather than trusted.
      if (node.tagName !== 'SPAN') {
        appendHighlightNodes(target, node.childNodes);
        continue;
      }
      var span = document.createElement('span');
      var className = node.getAttribute('class') || '';
      if (/^hljs[\w-]*( hljs[\w-]*)*$/.test(className)) {
        span.className = className;
      }
      appendHighlightNodes(span, node.childNodes);
      target.appendChild(span);
    }
  }

  function renderCodeFence(block) {
    var lines = block.split('\n');
    var firstLine = lines[0];
    var language = firstLine.replace(/^```\s*/, '').trim();
    var code = lines.slice(1);
    if (code.length > 0 && /^```\s*$/.test(code[code.length - 1])) {
      code.pop();
    }
    var codeText = code.join('\n');

    var wrapper = document.createElement('div');
    wrapper.className = 'chat-code-block';

    var header = document.createElement('div');
    header.className = 'chat-code-block-header';

    var langLabel = document.createElement('span');
    langLabel.className = 'chat-code-block-lang';
    langLabel.textContent = language;
    header.appendChild(langLabel);

    var actions = document.createElement('div');
    actions.className = 'chat-code-block-actions';

    var copyBtn = document.createElement('button');
    copyBtn.className = 'chat-code-btn';
    copyBtn.title = 'Copy to clipboard';
    copyBtn.setAttribute('aria-label', 'Copy to clipboard');
    copyBtn.innerHTML = COPY_ICON;
    copyBtn.addEventListener('click', function() {
      if (!navigator.clipboard) { return; }
      navigator.clipboard.writeText(codeText).then(function() {
        copyBtn.innerHTML = COPIED_ICON;
        copyBtn.classList.add('chat-code-btn--copied');
        setTimeout(function() {
          copyBtn.innerHTML = COPY_ICON;
          copyBtn.classList.remove('chat-code-btn--copied');
        }, 1500);
      });
    });
    actions.appendChild(copyBtn);

    var insertBtn = document.createElement('button');
    insertBtn.className = 'chat-code-btn';
    insertBtn.title = 'Insert at cursor in the last active editor';
    insertBtn.setAttribute('aria-label', 'Insert at cursor');
    insertBtn.innerHTML = INSERT_ICON;
    insertBtn.addEventListener('click', function () {
      vscode.postMessage({ type: 'insertCodeAtCursor', payload: { code: codeText } });
    });
    actions.appendChild(insertBtn);

    var newFileBtn = document.createElement('button');
    newFileBtn.className = 'chat-code-btn';
    newFileBtn.title = 'Open as a new unsaved file';
    newFileBtn.setAttribute('aria-label', 'Open as a new file');
    newFileBtn.innerHTML = NEWFILE_ICON;
    newFileBtn.addEventListener('click', function () {
      vscode.postMessage({
        type: 'createFileFromCode',
        payload: language ? { code: codeText, language: language } : { code: codeText },
      });
    });
    actions.appendChild(newFileBtn);

    var applyBtn = document.createElement('button');
    applyBtn.className = 'chat-code-btn';
    applyBtn.title = 'Review a diff, then replace the selection (or the whole file)';
    applyBtn.setAttribute('aria-label', 'Apply with diff preview');
    applyBtn.innerHTML = APPLY_ICON;
    applyBtn.addEventListener('click', function () {
      vscode.postMessage({ type: 'applyCodeToFile', payload: { code: codeText } });
    });
    actions.appendChild(applyBtn);

    var termBtn = document.createElement('button');
    termBtn.className = 'chat-code-btn';
    termBtn.title = 'Send to terminal';
    termBtn.setAttribute('aria-label', 'Send to terminal');
    termBtn.innerHTML = TERMINAL_ICON;
    termBtn.addEventListener('click', function() {
      vscode.postMessage({ type: 'sendToTerminal', payload: { code: codeText } });
      termBtn.classList.add('chat-code-btn--active');
      setTimeout(function() { termBtn.classList.remove('chat-code-btn--active'); }, 600);
    });
    actions.appendChild(termBtn);

    header.appendChild(actions);
    wrapper.appendChild(header);

    var pre = document.createElement('pre');
    var codeEl = document.createElement('code');
    if (language) {
      codeEl.setAttribute('data-lang', language);
    }
    applySyntaxHighlight(codeEl, codeText, language);
    pre.appendChild(codeEl);
    wrapper.appendChild(pre);
    return wrapper;
  }

  function renderHeading(block) {
    var match = /^(#{1,6})\s+([\s\S]+)$/.exec(block);
    var level = match ? match[1].length : 1;
    var element = document.createElement('h' + Math.min(level, 6));
    appendInlineMarkdown(element, match ? match[2].trim() : block);
    return element;
  }

  function isListBlock(block) {
    var lines = block.split('\n').filter(function (line) { return line.trim().length > 0; });
    if (lines.length === 0) {
      return false;
    }
    return lines.every(function (line) {
      return /^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line);
    });
  }

  function renderList(block) {
    var lines = block.split('\n').filter(function (line) { return line.trim().length > 0; });
    var ordered = lines.length > 0 && /^\d+\.\s+/.test(lines[0]);
    var list = document.createElement(ordered ? 'ol' : 'ul');
    for (var i = 0; i < lines.length; i += 1) {
      var item = document.createElement('li');
      appendInlineMarkdown(item, lines[i].replace(ordered ? /^\d+\.\s+/ : /^[-*]\s+/, ''));
      list.appendChild(item);
    }
    return list;
  }

  function renderBlockquote(block) {
    var quote = document.createElement('blockquote');
    var lines = block.split('\n').map(function (line) {
      return line.replace(/^>\s?/, '');
    });
    appendInlineMarkdown(quote, lines.join('\n'));
    return quote;
  }

  function renderThinkingNote(block) {
    var paragraph = document.createElement('p');
    paragraph.className = 'thinking-note';
    appendInlineMarkdown(paragraph, block.replace(/^_/, '').replace(/_$/, ''));
    return paragraph;
  }

  function renderParagraph(block) {
    var paragraph = document.createElement('p');
    appendInlineMarkdown(paragraph, block.replace(/\n/g, '  \n'));
    return paragraph;
  }

  function appendInlineMarkdown(container, value) {
    var text = typeof value === 'string' ? value : '';
    if (!text) {
      return;
    }

    var tokens = [];
    var pattern = /(\[[^\]]+\]\(([^)]+)\)|`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_[^_]+_)/g;
    var lastIndex = 0;
    var match;
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > lastIndex) {
        tokens.push({ type: 'text', value: text.slice(lastIndex, match.index) });
      }
      tokens.push({ type: 'token', value: match[0], href: match[2] });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
      tokens.push({ type: 'text', value: text.slice(lastIndex) });
    }

    for (var i = 0; i < tokens.length; i += 1) {
      var token = tokens[i];
      if (token.type === 'text') {
        appendTextWithLineBreaks(container, token.value);
        continue;
      }

      var raw = token.value;
      if (/^`[^`]+`$/.test(raw)) {
        var code = document.createElement('code');
        code.textContent = raw.slice(1, -1);
        container.appendChild(code);
        continue;
      }

      if (/^\[[^\]]+\]\(([^)]+)\)$/.test(raw)) {
        var linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(raw);
        var href = linkMatch ? linkMatch[2] : '';
        var link = document.createElement('a');
        link.textContent = linkMatch ? linkMatch[1] : raw;
        var classified = classifyLinkHref(href);
        if (classified.kind === 'file') {
          // A file reference is the commonest link a model emits, and until now
          // it either did nothing (relative href in a webview resolves against
          // vscode-webview://) or rendered struck through as though the file had
          // been deleted. Route it to the host, which owns the workspace root
          // and is the only side that can decide the path is inside it.
          link.classList.add('file-link');
          link.href = '#';
          link.title = 'Open ' + classified.reference + ' in the editor';
          link.addEventListener('click', function (reference) {
            return function (event) {
              event.preventDefault();
              vscode.postMessage({ type: 'openFileReference', payload: reference });
            };
          }(classified.reference));
        } else if (classified.kind === 'blocked') {
          // Rewritten to '#', but the anchor still rendered link-coloured and
          // underlined — indistinguishable from a working link that simply did
          // nothing. Mark it so it reads as inert and says why.
          link.href = '#';
          link.classList.add('blocked-link');
          link.title = 'This link was blocked: only http, https, mailto and workspace file paths are allowed.';
        } else {
          link.href = classified.href;
          link.target = '_blank';
          link.rel = 'noreferrer noopener';
        }
        container.appendChild(link);
        continue;
      }

      if (/^(\*\*|__)[\s\S]+(\*\*|__)$/.test(raw)) {
        var strong = document.createElement('strong');
        appendTextWithLineBreaks(strong, raw.slice(2, -2));
        container.appendChild(strong);
        continue;
      }

      if (/^(\*|_)[\s\S]+(\*|_)$/.test(raw)) {
        var em = document.createElement('em');
        appendTextWithLineBreaks(em, raw.slice(1, -1));
        container.appendChild(em);
      }
    }
  }

  function appendTextWithLineBreaks(container, value) {
    var parts = String(value).split(/\n/);
    for (var i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        container.appendChild(document.createElement('br'));
      }
      if (parts[i]) {
        container.appendChild(document.createTextNode(parts[i]));
      }
    }
  }

  /**
   * What kind of destination a link names, decided before anything is rendered.
   *
   * Three outcomes rather than the previous two, because "allowed" and "usable"
   * were not the same thing: a workspace-relative href passed the old allowlist
   * and then rendered as an ordinary anchor that did nothing when clicked, while
   * the same file named as `file:///…` or `C:\…` failed it and rendered struck
   * through — the presentation reserved for content that no longer applies. Both
   * are file references, and the host can open either.
   *
   * The webview never decides whether a path is inside the workspace; it only
   * decides that the text is shaped like a path and hands it over. Containment
   * is the host's call, because the host is the side that knows the root.
   */
  function classifyLinkHref(href) {
    var value = String(href || '').trim();
    if (/^(https?:|mailto:)/i.test(value)) {
      return { kind: 'external', href: value };
    }
    // A bare fragment is an in-document anchor, not a file.
    if (/^#/.test(value)) {
      return { kind: 'external', href: value };
    }
    if (looksLikeFileReference(value)) {
      return { kind: 'file', href: '#', reference: value };
    }
    return { kind: 'blocked', href: '#' };
  }

  /**
   * Path-shaped, and short enough to be a path rather than prose.
   *
   * Deliberately requires a separator or a file extension: `[docs](docs)` is far
   * more likely to be a broken link than a file, and offering to open it would
   * produce a failure notice for something nobody meant as a path.
   */
  function looksLikeFileReference(value) {
    if (!value || value.length > 500) {
      return false;
    }
    if (/^[a-z][a-z0-9+.\-]*:/i.test(value) && !/^file:\/\//i.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) {
      // Any scheme other than file:, and other than a Windows drive letter,
      // is not a workspace path — vscode:, javascript:, data: all land here.
      return false;
    }
    var withoutAnchor = value.replace(/(?:#L?\d+(?:[-,]\d+)?|:\d+(?::\d+)?)$/i, '');
    if (!withoutAnchor) {
      return false;
    }
    if (/[\s<>"'|?*]/.test(withoutAnchor)) {
      return false;
    }
    return /[\\/]/.test(withoutAnchor) || /\.[A-Za-z0-9]{1,12}$/.test(withoutAnchor);
  }

  function createDeleteButton(entryId) {
    var button = document.createElement('button');
    button.className = 'vote-btn delete-btn';
    button.type = 'button';
    button.setAttribute('aria-label', 'Delete message');
    button.title = 'Delete message';
    button.innerHTML = getTrashIconMarkup();
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      vscode.postMessage({ type: 'deleteMessage', payload: entryId });
    });
    return button;
  }

  function getTrashIconMarkup() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M9 4h6"></path>'
      + '<path d="M5 7h14"></path>'
      + '<path d="M8 7v11.5c0 .8.7 1.5 1.5 1.5h5c.8 0 1.5-.7 1.5-1.5V7"></path>'
      + '<path d="M10 10.5v5"></path>'
      + '<path d="M14 10.5v5"></path>'
      + '</svg>';
  }

  function createVoteButton(entryId, vote, active) {
    var button = document.createElement('button');
    button.className = 'vote-btn' + (active ? ' active' : '');
    button.type = 'button';
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    button.setAttribute('aria-label', vote === 'up' ? 'Thumbs up' : 'Thumbs down');
    button.title = vote === 'up' ? 'Thumbs up' : 'Thumbs down';
    button.innerHTML = vote === 'up' ? getThumbIconMarkup(false) : getThumbIconMarkup(true);
    button.addEventListener('click', function () {
      vscode.postMessage({
        type: 'voteAssistantMessage',
        payload: {
          entryId: entryId,
          vote: active ? 'clear' : vote,
        },
      });
    });
    return button;
  }

  function getThumbIconMarkup(isDown) {
    var transform = isDown ? ' transform="rotate(180 12 12)"' : '';
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<g' + transform + '>'
      + '<path d="M14 10V5.5c0-1.6 1.2-3 2.7-3.3l.8-.2v6.5h2.9c1.1 0 1.9 1 1.7 2.1l-1.2 7.2c-.2 1-1 1.7-2 1.7H9.5c-.8 0-1.5-.7-1.5-1.5V11c0-.6.2-1.1.6-1.5l4-4.5c.4-.4.9-.7 1.4-.8Z"></path>'
      + '<path d="M4 10h4v10H5.5C4.7 20 4 19.3 4 18.5V10Z"></path>'
      + '</g>'
      + '</svg>';
  }

  function renderThinkingIndicator(hasContent) {
    var wrapper = document.createElement('div');
    wrapper.className = 'thinking-indicator' + (hasContent ? ' compact' : '');

    var logo = document.createElement('div');
    logo.className = 'thinking-logo atlas-globe-loader';
    logo.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<circle class="atlas-outline" cx="12" cy="12" r="10"></circle>'
      + '<g class="atlas-axis">'
      + '<path d="M12 2 C7 7, 7 17, 12 22"></path>'
      + '<path d="M12 2 C17 7, 17 17, 12 22"></path>'
      + '<line x1="2" y1="12" x2="22" y2="12"></line>'
      + '</g>'
      + '</svg>';

    var copy = document.createElement('div');
    copy.className = 'thinking-copy';

    var title = document.createElement('div');
    title.className = 'thinking-title';
    title.textContent = stopRequested ? 'Stopping' : 'AtlasMind is thinking';

    var subtitle = document.createElement('div');
    subtitle.className = 'thinking-subtitle';
    // Three states, three plain sentences. The old text for the last one --
    // "The model has not stopped; waiting for the next token batch" -- answered
    // a question nobody asked, in a vocabulary nobody outside this repository
    // uses, and contradicted the transcript whenever Stop had been pressed.
    subtitle.textContent = stopRequested
      ? 'Stopping — finishing the step in progress.'
      : hasContent
        ? 'Still writing…'
        : 'Thinking — nothing written yet.';

    copy.appendChild(title);
    copy.appendChild(subtitle);
    wrapper.appendChild(logo);
    wrapper.appendChild(copy);
    return wrapper;
  }

  function renderThoughtSummary(thoughtSummary) {
    var details = document.createElement('details');
    details.className = 'thought-details transcript-disclosure';

    var statusChip;
    if (thoughtSummary.status && thoughtSummary.statusLabel) {
      statusChip = document.createElement('span');
      statusChip.className = 'thought-status-chip ' + thoughtSummary.status;
      statusChip.textContent = thoughtSummary.statusLabel;
    }

    var summary = createDisclosureSummary(
      thoughtSummary.label || 'Thinking summary',
      truncateText(thoughtSummary.summary || '', 72),
      statusChip
    );
    details.appendChild(summary);

    var body = document.createElement('div');
    body.className = 'transcript-disclosure-body';

    if (thoughtSummary.summary) {
      var summaryText = document.createElement('p');
      summaryText.className = 'thought-summary';
      summaryText.textContent = thoughtSummary.summary;
      body.appendChild(summaryText);
    }

    if (Array.isArray(thoughtSummary.bullets) && thoughtSummary.bullets.length > 0) {
      var list = document.createElement('ul');
      list.className = 'thought-list';
      for (var i = 0; i < thoughtSummary.bullets.length; i++) {
        var item = document.createElement('li');
        item.textContent = thoughtSummary.bullets[i];
        list.appendChild(item);
      }
      body.appendChild(list);
    }

    details.appendChild(body);

    return details;
  }

  function renderRunReviewBubble(run) {
    var bubble = document.createElement('div');
    bubble.className = 'run-review-bubble';

    var header = document.createElement('div');
    header.className = 'run-review-header';

    var titleBlock = document.createElement('div');
    var eyebrow = document.createElement('div');
    eyebrow.className = 'run-review-kicker';
    eyebrow.textContent = 'Autonomous run review';
    var title = document.createElement('h4');
    title.className = 'run-review-title';
    title.textContent = run.shortTitle || 'Review autonomous run';
    titleBlock.appendChild(eyebrow);
    titleBlock.appendChild(title);

    var status = document.createElement('div');
    status.className = 'run-review-pill';
    status.textContent = describeRunReview(run);

    header.appendChild(titleBlock);
    header.appendChild(status);
    bubble.appendChild(header);

    var goal = document.createElement('p');
    goal.className = 'run-review-goal';
    goal.textContent = run.goal;
    bubble.appendChild(goal);

    var summary = document.createElement('div');
    summary.className = 'run-review-summary';
    summary.textContent = run.pendingReviewCount > 0
      ? run.pendingReviewCount + ' file change' + (run.pendingReviewCount === 1 ? ' is' : 's are') + ' still waiting for review.'
      : 'Every file in this autonomous run has been reviewed.';
    bubble.appendChild(summary);

    var controls = document.createElement('div');
    controls.className = 'run-review-controls';
    controls.appendChild(createRunReviewActionButton('Approve all', 'accepted', run.id));
    controls.appendChild(createRunReviewActionButton('Dismiss all', 'dismissed', run.id));

    var centerButton = document.createElement('button');
    centerButton.type = 'button';
    centerButton.className = 'run-review-open-center';
    centerButton.textContent = 'Open Run Center';
    centerButton.addEventListener('click', function () {
      vscode.postMessage({ type: 'openProjectRunCenter', payload: run.id });
    });
    controls.appendChild(centerButton);
    bubble.appendChild(controls);

    var fileList = document.createElement('div');
    fileList.className = 'run-review-file-list';
    var files = Array.isArray(run.reviewFiles) ? run.reviewFiles : [];
    if (files.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'This autonomous run did not record any changed files.';
      fileList.appendChild(empty);
    } else {
      for (var index = 0; index < files.length; index += 1) {
        fileList.appendChild(renderRunReviewFileRow(run.id, files[index]));
      }
    }
    bubble.appendChild(fileList);
    return bubble;
  }

  function renderRunReviewFileRow(runId, file) {
    var row = document.createElement('div');
    row.className = 'run-review-file-row ' + file.decision;

    var link = document.createElement('button');
    link.type = 'button';
    link.className = 'run-review-file-link';
    link.textContent = file.relativePath;
    link.addEventListener('click', function () {
      vscode.postMessage({ type: 'openRunReviewFile', payload: { runId: runId, relativePath: file.relativePath } });
    });
    row.appendChild(link);

    var meta = document.createElement('div');
    meta.className = 'run-review-file-meta';
    meta.textContent = file.status + (Array.isArray(file.sourceTitles) && file.sourceTitles.length > 0
      ? ' • ' + file.sourceTitles.join(', ')
      : '');
    row.appendChild(meta);

    var actions = document.createElement('div');
    actions.className = 'run-review-file-actions';
    actions.appendChild(createRunReviewActionButton('Approve file', 'accepted', runId, file.relativePath, file.decision === 'accepted'));
    actions.appendChild(createRunReviewActionButton('Dismiss file', 'dismissed', runId, file.relativePath, file.decision === 'dismissed'));
    row.appendChild(actions);

    return row;
  }

  function createRunReviewActionButton(label, decision, runId, relativePath, active) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'run-review-decision-btn ' + decision + (active ? ' active' : '');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.textContent = decision === 'accepted' ? '✓' : '✕';
    button.addEventListener('click', function () {
      vscode.postMessage(relativePath
        ? { type: 'reviewRunFile', payload: { runId: runId, relativePath: relativePath, decision: decision } }
        : { type: 'reviewRunAll', payload: { runId: runId, decision: decision } });
    });
    return button;
  }

  function renderPendingRunReview(summary, selectedRunId) {
    var hasPending = summary && Array.isArray(summary.runs) && summary.runs.length > 0 && summary.totalPendingFiles > 0;
    pendingRunReviewBar.classList.toggle('hidden', !hasPending);
    if (!hasPending) {
      pendingRunReviewFlyout.innerHTML = '';
      setPendingRunReviewFlyoutOpen(false);
      return;
    }

    pendingRunReviewTitle.textContent = 'Autonomous review pending';
    pendingRunReviewSummary.textContent = summary.totalPendingFiles + ' file change' + (summary.totalPendingFiles === 1 ? ' is' : 's are') + ' still waiting for review.';

    pendingRunReviewFlyout.innerHTML = '';
    for (var runIndex = 0; runIndex < summary.runs.length; runIndex += 1) {
      var run = summary.runs[runIndex];
      var section = document.createElement('div');
      section.className = 'pending-run-section';

      var header = document.createElement('div');
      header.className = 'pending-run-header';
      var title = document.createElement('div');
      title.className = 'pending-run-title';
      title.textContent = run.shortTitle;
      header.appendChild(title);

      var openButton = document.createElement('button');
      openButton.type = 'button';
      openButton.className = 'pending-run-open-btn' + (selectedRunId === run.runId ? ' active' : '');
      openButton.title = 'Open autonomous review bubble';
      openButton.textContent = '↗';
      openButton.addEventListener('click', function (runId) {
        return function () {
          vscode.postMessage({ type: 'openProjectRun', payload: runId });
        };
      }(run.runId));
      header.appendChild(openButton);
      section.appendChild(header);

      var bulkActions = document.createElement('div');
      bulkActions.className = 'pending-run-bulk-actions';
      bulkActions.appendChild(createRunReviewActionButton('Approve all pending files', 'accepted', run.runId));
      bulkActions.appendChild(createRunReviewActionButton('Dismiss all pending files', 'dismissed', run.runId));
      section.appendChild(bulkActions);

      for (var fileIndex = 0; fileIndex < run.pendingFiles.length; fileIndex += 1) {
        var file = run.pendingFiles[fileIndex];
        section.appendChild(renderRunReviewFileRow(run.runId, {
          relativePath: file.relativePath,
          status: file.status,
          decision: 'pending',
          uriPath: file.uriPath,
          sourceTitles: [],
        }));
      }

      pendingRunReviewFlyout.appendChild(section);
    }

    if (!pendingRunReviewFlyoutOpen) {
      pendingRunReviewFlyout.classList.add('hidden');
    }
  }

  function renderRunInspector(run) {
    runInspector.innerHTML = '';
    if (!run) {
      return;
    }

    var summary = document.createElement('div');
    summary.className = 'run-card';

    var h3 = document.createElement('h3');
    h3.textContent = run.goal;
    summary.appendChild(h3);

    var pill = document.createElement('div');
    pill.className = 'run-status-pill';
    pill.textContent = describeRun(run);
    summary.appendChild(pill);

    var metaP = document.createElement('p');
    metaP.className = 'session-meta';
    metaP.textContent = 'Batch ' + (run.totalBatches > 0 ? run.currentBatch + '/' + run.totalBatches : 'n/a') + ' \u2022 Updated ' + run.updatedAt;
    summary.appendChild(metaP);

    var actionRow = document.createElement('div');
    actionRow.className = 'row';
    var openCenter = document.createElement('button');
    openCenter.textContent = 'Open Run Center';
    openCenter.addEventListener('click', function () {
      vscode.postMessage({ type: 'openProjectRunCenter', payload: run.id });
    });
    actionRow.appendChild(openCenter);
    summary.appendChild(actionRow);
    runInspector.appendChild(summary);

    var logCard = document.createElement('div');
    logCard.className = 'run-card';
    var logH4 = document.createElement('h4');
    logH4.textContent = 'Recent Activity';
    logCard.appendChild(logH4);
    var logList = document.createElement('div');
    logList.className = 'run-log-list';
    var logs = Array.isArray(run.logs) ? run.logs.slice(-8).reverse() : [];
    if (logs.length === 0) {
      var emptyLog = document.createElement('div');
      emptyLog.className = 'empty-state';
      emptyLog.textContent = 'No logs recorded yet.';
      logList.appendChild(emptyLog);
    } else {
      for (var li = 0; li < logs.length; li++) {
        var logEntry = logs[li];
        var logItem = document.createElement('div');
        logItem.className = 'subtask-item';

        var strong = document.createElement('strong');
        strong.textContent = logEntry.level.toUpperCase();
        logItem.appendChild(strong);

        var tsDiv = document.createElement('div');
        tsDiv.className = 'session-meta';
        tsDiv.textContent = logEntry.timestamp;
        logItem.appendChild(tsDiv);

        var msgDiv = document.createElement('div');
        msgDiv.textContent = logEntry.message;
        logItem.appendChild(msgDiv);

        logList.appendChild(logItem);
      }
    }
    logCard.appendChild(logList);
    runInspector.appendChild(logCard);

    var subtasksCard = document.createElement('div');
    subtasksCard.className = 'run-card';
    var stH4 = document.createElement('h4');
    stH4.textContent = 'Sub-Agent Work';
    subtasksCard.appendChild(stH4);
    var subtaskList = document.createElement('div');
    subtaskList.className = 'subtask-list';
    var artifacts = Array.isArray(run.subTaskArtifacts) ? run.subTaskArtifacts : [];
    if (artifacts.length === 0) {
      var emptySt = document.createElement('div');
      emptySt.className = 'empty-state';
      emptySt.textContent = 'No subtask artifacts recorded yet.';
      subtaskList.appendChild(emptySt);
    } else {
      for (var ai = 0; ai < artifacts.length; ai++) {
        var artifact = artifacts[ai];
        var stItem = document.createElement('div');
        stItem.className = 'subtask-item';
        var changedCount = Array.isArray(artifact.changedFiles) ? artifact.changedFiles.length : 0;

        var stStrong = document.createElement('strong');
        stStrong.textContent = artifact.title;
        stItem.appendChild(stStrong);

        var stMeta = document.createElement('div');
        stMeta.className = 'session-meta';
        stMeta.textContent = artifact.role + ' \u2022 ' + artifact.status + ' \u2022 ' + changedCount + ' file' + (changedCount === 1 ? '' : 's');
        stItem.appendChild(stMeta);

        var stOut = document.createElement('div');
        stOut.textContent = artifact.outputPreview || 'No output yet.';
        stItem.appendChild(stOut);

        subtaskList.appendChild(stItem);
      }
    }
    subtasksCard.appendChild(subtaskList);
    runInspector.appendChild(subtasksCard);
  }

  // --- Event listeners ---

  sendPrompt.addEventListener('click', submitPrompt);
  stopPrompt.addEventListener('click', function () {
    // Recorded here, not inferred later: between the click and the host
    // confirming the turn is over, the panel used to keep insisting the model
    // "has not stopped" -- technically true and exactly the wrong thing to say
    // to somebody who just pressed Stop and is watching to see whether it
    // worked.
    stopRequested = true;
    setStatusText('Stopping…');
    renderTranscriptFromLatestState();
    vscode.postMessage({ type: 'stopPrompt' });
  });


  /**
   * Matches from the other stored sessions.
   *
   * Rendered under the in-session results rather than mixed into them: a hit in
   * a conversation you are not looking at is a different thing from a hit in
   * this one, and merging them would make the counter meaningless.
   */
  function renderCrossSessionResults(payload) {
    var existing = document.getElementById('crossSessionResults');
    if (existing) {
      existing.remove();
    }
    if (!payload || !Array.isArray(payload.results) || payload.results.length === 0 || !isSearchMode) {
      return;
    }
    var elsewhere = payload.results.filter(function (result) {
      return !latestState || result.sessionId !== latestState.selectedSessionId;
    });
    if (elsewhere.length === 0) {
      return;
    }

    var section = document.createElement('section');
    section.id = 'crossSessionResults';
    section.className = 'cross-session-results';

    var heading = document.createElement('div');
    heading.className = 'cross-session-heading';
    heading.textContent = 'In other chats (' + elsewhere.length + (payload.capped ? '+' : '') + ')';
    section.appendChild(heading);

    elsewhere.forEach(function (result) {
      var row = document.createElement('button');
      row.type = 'button';
      row.className = 'cross-session-result';
      var where = document.createElement('div');
      where.className = 'cross-session-where';
      where.textContent = result.sessionTitle;
      var snippet = document.createElement('div');
      snippet.className = 'cross-session-snippet';
      snippet.textContent = result.snippet;
      row.appendChild(where);
      row.appendChild(snippet);
      row.addEventListener('click', function () {
        // Opening the session is the whole point of the result; the host
        // decides what "select" means, as it does for every other row.
        vscode.postMessage({ type: 'selectSession', payload: result.sessionId });
      });
      section.appendChild(row);
    });

    transcript.appendChild(section);
  }

  // ---- Dictation ---------------------------------------------------------
  //
  // Capture here, transcribe on the host. The audio pipeline is the one the
  // Voice Panel already proves works — getUserMedia, downsample to 16 kHz mono,
  // encode WAV — rather than a second implementation that would drift from it.
  //
  // The transcript is inserted at the caret and never submitted. Speech
  // recognition gets words wrong, and a mis-heard sentence that sends itself is
  // a turn the operator did not ask for, with a cost attached.
  var dictateBtn = document.getElementById('dictate');
  var dictationStream = null;
  var dictationContext = null;
  var dictationChunks = [];
  var dictationActive = false;

  function setDictationActive(active) {
    dictationActive = active;
    dictateBtn.classList.toggle('recording', active);
    dictateBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    dictateBtn.title = active ? 'Stop recording and transcribe' : 'Dictate a message';
  }

  function stopDictationCapture() {
    if (dictationStream) {
      dictationStream.getTracks().forEach(function (track) { track.stop(); });
      dictationStream = null;
    }
    if (dictationContext) {
      try { dictationContext.close(); } catch (error) { /* already closed */ }
      dictationContext = null;
    }
  }

  function mergeFloat32(chunks) {
    var total = 0;
    chunks.forEach(function (chunk) { total += chunk.length; });
    var merged = new Float32Array(total);
    var offset = 0;
    chunks.forEach(function (chunk) { merged.set(chunk, offset); offset += chunk.length; });
    return merged;
  }

  function downsampleTo16k(samples, inRate) {
    var outRate = 16000;
    if (inRate === outRate || inRate <= 0) { return samples; }
    var ratio = inRate / outRate;
    var newLength = Math.round(samples.length / ratio);
    var out = new Float32Array(newLength);
    for (var i = 0; i < newLength; i++) {
      var idx = i * ratio;
      var i0 = Math.floor(idx);
      var i1 = Math.min(i0 + 1, samples.length - 1);
      var frac = idx - i0;
      out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
    }
    return out;
  }

  function writeAscii(view, offset, text) {
    for (var i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  }

  function encodeWav(samples, sampleRate) {
    var buffer = new ArrayBuffer(44 + samples.length * 2);
    var view = new DataView(buffer);
    writeAscii(view, 0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeAscii(view, 8, 'WAVE');
    writeAscii(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(view, 36, 'data');
    view.setUint32(40, samples.length * 2, true);
    var offset = 44;
    for (var i = 0; i < samples.length; i++) {
      var s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      offset += 2;
    }
    return buffer;
  }

  function arrayBufferToBase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var binary = '';
    // Chunked, because String.fromCharCode.apply on a multi-megabyte array
    // overflows the argument list.
    for (var i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return btoa(binary);
  }

  function finishDictation(send) {
    if (!dictationActive) { return; }
    var sampleRate = dictationContext ? dictationContext.sampleRate : 16000;
    var chunks = dictationChunks;
    dictationChunks = [];
    setDictationActive(false);
    stopDictationCapture();
    if (!send || chunks.length === 0) {
      setStatusText('Ready.');
      return;
    }
    var wav = encodeWav(downsampleTo16k(mergeFloat32(chunks), sampleRate), 16000);
    vscode.postMessage({ type: 'transcribeAudio', payload: { dataBase64: arrayBufferToBase64(wav) } });
  }

  function startDictation() {
    var media = navigator && navigator.mediaDevices;
    if (!media || typeof media.getUserMedia !== 'function') {
      setStatusText('This window cannot record audio.');
      return;
    }
    media.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
      .then(function (stream) {
        dictationStream = stream;
        var AudioCtx = window.AudioContext || window.webkitAudioContext;
        dictationContext = new AudioCtx();
        var source = dictationContext.createMediaStreamSource(stream);
        var processor = dictationContext.createScriptProcessor(4096, 1, 1);
        dictationChunks = [];
        processor.onaudioprocess = function (event) {
          dictationChunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
        };
        source.connect(processor);
        processor.connect(dictationContext.destination);
        setDictationActive(true);
        setStatusText('Recording — click again to transcribe.');
      })
      .catch(function (error) {
        setStatusText('Microphone unavailable — ' + (error && error.message ? error.message : 'permission denied'));
      });
  }

  dictateBtn.addEventListener('click', function () {
    if (dictationActive) { finishDictation(true); } else { startDictation(); }
  });

  dictateBtn.addEventListener('keydown', function (event) {
    // Escape abandons the recording rather than transcribing it: somebody who
    // changes their mind mid-sentence should not have to delete the result.
    if (event.key === 'Escape' && dictationActive) {
      event.stopPropagation();
      finishDictation(false);
    }
  });

  // ---- Context meter -----------------------------------------------------
  //
  // What the next turn would carry, against whichever ceiling actually applies.
  // When a model is known the bar is a share of its real context window; when
  // none is, it falls back to the operator's own session budget rather than
  // inventing a percentage of a window nobody chose.
  //
  // The unsent draft is added here rather than server-side, because recomputing
  // the session context per keystroke would mean rebuilding it per character.
  var contextMeter = document.getElementById('contextMeter');
  var contextMeterFill = document.getElementById('contextMeterFill');
  var contextMeterLabel = document.getElementById('contextMeterLabel');
  var contextMeterToggle = document.getElementById('contextMeterToggle');
  var contextBreakdown = document.getElementById('contextBreakdown');
  var contextBreakdownOpen = false;

  function formatMeterCount(value) {
    return value >= 1000 ? (Math.round(value / 100) / 10) + 'k' : String(value);
  }

  function renderContextMeter() {
    var meter = latestState && latestState.contextMeter;
    if (!meter) {
      contextMeter.classList.add('hidden');
      return;
    }

    var draft = promptInput && typeof promptInput.value === 'string' ? promptInput.value : '';
    var draftTokens = draft.length > 0 ? Math.ceil(draft.length / 4) : 0;
    var used = meter.estimatedTokens + draftTokens;

    var ratio;
    var label;
    if (meter.contextWindow) {
      ratio = used / meter.contextWindow;
      label = formatMeterCount(used) + ' / ' + formatMeterCount(meter.contextWindow) + ' tokens';
    } else {
      // No model resolved yet: measure against the session budget, and say so,
      // rather than presenting a share of a window that is not in play.
      var chars = meter.contextChars + draft.length;
      ratio = meter.charBudget > 0 ? chars / meter.charBudget : 0;
      label = 'carrying ' + meter.turnCount + ' of ' + meter.turnLimit + ' turns';
    }

    var percent = Math.max(0, Math.min(1, ratio));
    contextMeterFill.style.width = (percent * 100).toFixed(1) + '%';
    contextMeterLabel.textContent = label;
    contextMeter.classList.toggle('warn', percent >= 0.8);
    contextMeter.title = meter.modelId
      ? 'Estimated context for the next message, against ' + meter.modelId + "'s window. Older turns are dropped first."
      : 'Estimated context for the next message, against your session budget (atlasmind.chatSessionTurnLimit / chatSessionContextChars).';
    contextMeter.classList.remove('hidden');
    renderContextBreakdown(meter);
  }

  // ---- Context breakdown -------------------------------------------------
  //
  // The bar answers "am I near the limit". This answers the question people
  // actually ask when a model forgets something: what is in there, what goes
  // first, and what can I do about it.
  //
  // Everything here is decided host-side by `contextBudget`, including the
  // parts this reading *cannot* see. Those are drawn without a bar on purpose:
  // a zero-width bar would read as "nothing", which is the one thing an
  // unmeasured part does not mean.
  function formatPartSize(tokens) {
    return tokens >= 1000 ? (Math.round(tokens / 100) / 10) + 'k tokens' : tokens + ' tokens';
  }

  /** One row: name, size, and a bar — except where there is nothing to measure. */
  function appendContextPart(parent, part, measured) {
    var row = document.createElement('div');
    row.className = measured ? 'context-part' : 'context-part is-unmeasured';
    row.title = part.describes || '';

    var name = document.createElement('span');
    name.className = 'context-part-name';
    name.textContent = typeof part.itemCount === 'number'
      ? part.label + ' (' + part.itemCount + ')'
      : part.label;
    row.appendChild(name);

    var size = document.createElement('span');
    size.className = 'context-part-size';
    size.textContent = measured ? formatPartSize(part.estimatedTokens) : 'not measured here';
    row.appendChild(size);

    if (measured) {
      var bar = document.createElement('span');
      bar.className = 'context-part-bar';
      var fill = document.createElement('span');
      fill.style.width = (typeof part.sharePercent === 'number' ? part.sharePercent : 0).toFixed(1) + '%';
      bar.appendChild(fill);
      row.appendChild(bar);
    }

    parent.appendChild(row);
  }

  function appendContextNote(parent, text) {
    if (!text) { return; }
    var note = document.createElement('p');
    note.className = 'context-breakdown-note';
    note.textContent = text;
    parent.appendChild(note);
  }

  function renderContextBreakdown(meter) {
    var budget = meter && meter.budget;
    if (!contextBreakdown) { return; }
    if (!budget || !contextBreakdownOpen) {
      contextBreakdown.classList.add('hidden');
      return;
    }

    // Built as nodes rather than markup, like everything else in this file:
    // there is no escaper here because nothing is ever interpolated into HTML.
    contextBreakdown.textContent = '';

    var summary = document.createElement('p');
    summary.className = 'context-breakdown-summary';
    summary.textContent = meter.budgetSummary || '';
    contextBreakdown.appendChild(summary);

    (budget.parts || []).forEach(function (part) {
      appendContextPart(contextBreakdown, part, true);
    });
    (budget.unmeasured || []).forEach(function (part) {
      appendContextPart(contextBreakdown, part, false);
    });

    var first = (budget.trimOrder || [])[0];
    if (first) {
      var named = (budget.parts || []).concat(budget.unmeasured || []).filter(function (part) {
        return part.id === first;
      })[0];
      appendContextNote(contextBreakdown, 'Dropped first when it fills: ' + (named ? named.label : first) + '.');
    }
    appendContextNote(contextBreakdown, budget.caveat || '');

    appendContextPrune(contextBreakdown, meter);
    contextBreakdown.classList.remove('hidden');
  }

  /**
   * The one control that changes what is carried.
   *
   * It only ever asks for *fewer* turns — the setting is the operator's ceiling,
   * and a panel that could exceed it would be a setting with no effect — and it
   * changes the next message rather than any that have already run.
   */
  function appendContextPrune(parent, meter) {
    var limit = typeof meter.turnLimit === 'number' ? meter.turnLimit : 6;
    var carried = typeof meter.carriedTurns === 'number' ? meter.carriedTurns : limit;
    var options = [limit, Math.floor(limit / 2), 1, 0].filter(function (value, index, all) {
      return value >= 0 && value <= limit && all.indexOf(value) === index;
    });

    var row = document.createElement('div');
    row.className = 'context-prune';
    var lead = document.createElement('span');
    lead.textContent = 'Carry:';
    row.appendChild(lead);

    options.forEach(function (value) {
      var button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('data-carry-turns', String(value));
      button.setAttribute('aria-pressed', value === carried ? 'true' : 'false');
      button.textContent = value === limit ? 'all ' + limit : value === 0 ? 'none' : String(value);
      row.appendChild(button);
    });

    var trail = document.createElement('span');
    trail.textContent = 'earlier turns';
    row.appendChild(trail);
    parent.appendChild(row);
  }

  if (contextMeterToggle) {
    contextMeterToggle.addEventListener('click', function () {
      contextBreakdownOpen = !contextBreakdownOpen;
      contextMeterToggle.setAttribute('aria-expanded', contextBreakdownOpen ? 'true' : 'false');
      renderContextMeter();
    });
  }

  if (contextBreakdown) {
    contextBreakdown.addEventListener('click', function (event) {
      var button = event.target instanceof HTMLElement ? event.target.closest('[data-carry-turns]') : null;
      if (!button) { return; }
      var value = Number(button.getAttribute('data-carry-turns'));
      if (!Number.isFinite(value)) { return; }
      // The host clamps this against the configured limit; the panel is asking,
      // not deciding.
      vscode.postMessage({ type: 'setCarriedTurns', payload: value });
    });
  }

  // ---- Model pin ---------------------------------------------------------
  //
  // The router still chooses by default. This is an override on top of it, not
  // a replacement for it: "Auto" is the first option and the resting state, and
  // the footer keeps reporting whichever model actually answered — so a pin that
  // the router had to refuse (unhealthy, wrong capability) is visible rather
  // than silently assumed.
  //
  // Two scopes, because pinning a frontier model to compare one answer is a
  // different intent from changing how this conversation routes.
  var modelPin = document.getElementById('modelPin');
  var modelPinLabel = document.getElementById('modelPinLabel');
  var modelPinList = document.getElementById('modelPinList');
  var modelPinScope = 'turn';
  var modelPinOpen = false;

  function closeModelPin() {
    if (!modelPinOpen) { return; }
    modelPinOpen = false;
    modelPinList.classList.add('hidden');
    modelPin.setAttribute('aria-expanded', 'false');
  }

  function currentModelOverride() {
    return latestState && latestState.modelOverride ? latestState.modelOverride : undefined;
  }

  function renderModelPinButton() {
    var override = currentModelOverride();
    // The visible label stays short enough to sit in the icon row; what the
    // control *means* lives in the tooltip, which is the only place there is
    // room to say it. aria-label carries the same sentence, because a tooltip a
    // screen reader never announces is an explanation for some users only.
    if (override) {
      var short = String(override.modelId).split('/').pop() || override.modelId;
      modelPinLabel.textContent = short;
      modelPin.classList.add('pinned');
      modelPin.classList.remove('auto');
      setModelPinDescription(
        'Pinned to ' + override.modelId
        + (override.scope === 'turn' ? ' for the next message' : ' for this chat')
        + ' — click to change or clear',
      );
    } else {
      modelPinLabel.textContent = 'Auto';
      modelPin.classList.remove('pinned');
      modelPin.classList.add('auto');
      setModelPinDescription(
        'Auto model routing — AtlasMind picks the model for each message, on cost, speed and capability. '
        + 'Click to pin one instead.',
      );
    }
  }

  function setModelPinDescription(description) {
    modelPin.title = description;
    modelPin.setAttribute('aria-label', description);
  }

  function sendModelOverride(modelId) {
    vscode.postMessage({ type: 'setModelOverride', payload: { modelId: modelId, scope: modelPinScope } });
    closeModelPin();
  }

  function renderModelPinList() {
    modelPinList.innerHTML = '';
    var models = (latestState && Array.isArray(latestState.availableModels)) ? latestState.availableModels : [];
    var override = currentModelOverride();

    var auto = document.createElement('div');
    auto.className = 'composer-typeahead-item';
    auto.setAttribute('role', 'option');
    auto.setAttribute('aria-selected', override ? 'false' : 'true');
    var autoName = document.createElement('span');
    autoName.className = 'composer-typeahead-name';
    autoName.textContent = 'Auto';
    var autoDetail = document.createElement('span');
    autoDetail.className = 'composer-typeahead-detail';
    autoDetail.textContent = 'Router picks per task';
    auto.appendChild(autoName);
    auto.appendChild(autoDetail);
    auto.addEventListener('mousedown', function (event) {
      event.preventDefault();
      sendModelOverride(null);
    });
    modelPinList.appendChild(auto);

    if (models.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'composer-typeahead-empty';
      empty.textContent = 'No configured providers yet.';
      modelPinList.appendChild(empty);
      return;
    }

    models.forEach(function (model) {
      var row = document.createElement('div');
      row.className = 'composer-typeahead-item';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', override && override.modelId === model.id ? 'true' : 'false');

      var name = document.createElement('span');
      name.className = 'composer-typeahead-name';
      name.textContent = model.label;
      row.appendChild(name);

      var detail = document.createElement('span');
      detail.className = 'composer-typeahead-detail';
      detail.textContent = model.provider;
      row.appendChild(detail);

      row.addEventListener('mousedown', function (event) {
        event.preventDefault();
        sendModelOverride(model.id);
      });
      modelPinList.appendChild(row);
    });

    // The scope choice sits with the list rather than in a separate menu: it is
    // part of the same decision, and splitting it would make the common case
    // (just this once) take two gestures.
    var scopeRow = document.createElement('div');
    scopeRow.className = 'model-pin-scope';
    [['turn', 'Next message'], ['session', 'This chat']].forEach(function (option) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'icon-btn compact-icon-btn';
      button.textContent = option[1];
      button.setAttribute('aria-pressed', modelPinScope === option[0] ? 'true' : 'false');
      button.addEventListener('mousedown', function (event) {
        event.preventDefault();
        modelPinScope = option[0];
        renderModelPinList();
      });
      scopeRow.appendChild(button);
    });
    modelPinList.appendChild(scopeRow);
  }

  modelPin.addEventListener('click', function (event) {
    event.stopPropagation();
    modelPinOpen = !modelPinOpen;
    modelPinList.classList.toggle('hidden', !modelPinOpen);
    modelPin.setAttribute('aria-expanded', modelPinOpen ? 'true' : 'false');
    if (modelPinOpen) {
      renderModelPinList();
      document.addEventListener('click', closeModelPin, { once: true });
    }
  });

  modelPin.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && modelPinOpen) {
      event.stopPropagation();
      closeModelPin();
    }
  });

  // ---- Composer typeahead ------------------------------------------------
  //
  // One component for both triggers. `/` completes AtlasMind's own commands from
  // the list the router dispatches on, so it can never advertise something the
  // router would not recognise; `@` completes workspace files, which the host
  // searches because the webview has no filesystem.
  //
  // Focus stays in the textarea throughout — the list is a popup, never a focus
  // target — which is what keeps the caret where the operator left it and lets a
  // screen reader announce the highlighted option through aria-activedescendant.
  var typeaheadEl = document.getElementById('composerTypeahead');
  var typeaheadState = { open: false, kind: null, items: [], index: 0, start: -1, query: '' };
  var fileMentionTimer = null;
  var fileMentionQuery = '';

  function closeTypeahead() {
    if (!typeaheadState.open) { return; }
    typeaheadState.open = false;
    typeaheadState.items = [];
    typeaheadEl.classList.add('hidden');
    typeaheadEl.innerHTML = '';
    promptInput.setAttribute('aria-expanded', 'false');
    promptInput.removeAttribute('aria-activedescendant');
  }

  function renderTypeahead() {
    typeaheadEl.innerHTML = '';
    if (typeaheadState.items.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'composer-typeahead-empty';
      empty.textContent = typeaheadState.kind === 'file' ? 'No matching files' : 'No matching commands';
      typeaheadEl.appendChild(empty);
      promptInput.removeAttribute('aria-activedescendant');
      return;
    }
    typeaheadState.items.forEach(function (item, index) {
      var row = document.createElement('div');
      row.className = 'composer-typeahead-item';
      row.id = 'composer-typeahead-item-' + index;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', index === typeaheadState.index ? 'true' : 'false');

      var name = document.createElement('span');
      name.className = 'composer-typeahead-name';
      name.textContent = item.name;
      row.appendChild(name);

      if (item.detail) {
        var detail = document.createElement('span');
        detail.className = 'composer-typeahead-detail';
        detail.textContent = item.detail;
        row.appendChild(detail);
      }

      // mousedown, not click: click fires after the textarea has already lost
      // focus and the blur handler has closed the list.
      row.addEventListener('mousedown', function (event) {
        event.preventDefault();
        acceptTypeahead(index);
      });
      typeaheadEl.appendChild(row);
    });
    promptInput.setAttribute('aria-activedescendant', 'composer-typeahead-item-' + typeaheadState.index);
    var selected = typeaheadEl.children[typeaheadState.index];
    if (selected && typeof selected.scrollIntoView === 'function') {
      selected.scrollIntoView({ block: 'nearest' });
    }
  }

  function openTypeahead(kind, start, query, items) {
    typeaheadState.open = true;
    typeaheadState.kind = kind;
    typeaheadState.start = start;
    typeaheadState.query = query;
    typeaheadState.items = items;
    typeaheadState.index = 0;
    typeaheadEl.classList.remove('hidden');
    promptInput.setAttribute('aria-expanded', 'true');
    renderTypeahead();
  }

  function moveTypeahead(delta) {
    if (typeaheadState.items.length === 0) { return; }
    var count = typeaheadState.items.length;
    typeaheadState.index = (typeaheadState.index + delta + count) % count;
    renderTypeahead();
  }

  function acceptTypeahead(index) {
    var item = typeaheadState.items[typeof index === 'number' ? index : typeaheadState.index];
    if (!item) { return; }
    var value = promptInput.value;
    var caret = promptInput.selectionStart;
    var replacement = item.insert + ' ';
    promptInput.value = value.slice(0, typeaheadState.start) + replacement + value.slice(caret);
    var nextCaret = typeaheadState.start + replacement.length;
    promptInput.setSelectionRange(nextCaret, nextCaret);
    // A picked file is genuinely attached, not merely named: the token in the
    // prose says what the operator meant, and the attachment is what the model
    // actually receives.
    if (item.attachPath) {
      vscode.postMessage({ type: 'attachOpenFile', payload: item.attachPath });
    }
    closeTypeahead();
    promptInput.focus();
  }

  /** The slash or at-sign token the caret currently sits inside, if any. */
  function activeTypeaheadToken() {
    if (promptInput.selectionStart !== promptInput.selectionEnd) { return null; }
    var caret = promptInput.selectionStart;
    var value = promptInput.value;
    var index = caret - 1;
    while (index >= 0) {
      var ch = value.charAt(index);
      if (ch === '\n' || ch === ' ' || ch === '\t') { return null; }
      if (ch === '/' || ch === '@') {
        var before = index === 0 ? '' : value.charAt(index - 1);
        // A slash only starts a command at the very beginning of the prompt, so
        // a path typed mid-sentence stays prose - the same rule the router uses.
        if (ch === '/' && index !== 0) { return null; }
        if (ch === '@' && before !== '' && !/\s/.test(before)) { return null; }
        return { kind: ch === '/' ? 'command' : 'file', start: index, query: value.slice(index + 1, caret) };
      }
      index -= 1;
    }
    return null;
  }

  function refreshTypeahead() {
    var token = activeTypeaheadToken();
    if (!token) {
      closeTypeahead();
      return;
    }

    if (token.kind === 'command') {
      var commands = (latestState && Array.isArray(latestState.slashCommands)) ? latestState.slashCommands : [];
      var needle = token.query.toLowerCase();
      var matches = commands
        .filter(function (entry) { return entry.name.indexOf(needle) === 0; })
        .slice(0, 12)
        .map(function (entry) {
          return { name: '/' + entry.name, detail: entry.description || '', insert: '/' + entry.name };
        });
      openTypeahead('command', token.start, token.query, matches);
      return;
    }

    // Files come from the host, so the list opens immediately with whatever the
    // last reply held and is refreshed when the new one lands. Debounced, because
    // a workspace search per keystroke is a lot of searching.
    openTypeahead('file', token.start, token.query, typeaheadState.kind === 'file' ? typeaheadState.items : []);
    if (fileMentionTimer) { clearTimeout(fileMentionTimer); }
    fileMentionQuery = token.query;
    fileMentionTimer = setTimeout(function () {
      vscode.postMessage({ type: 'queryFileMentions', payload: { query: fileMentionQuery } });
    }, 150);
  }

  function applyFileMentions(payload) {
    // Discard a reply for something other than what is being typed now: replies
    // do not necessarily arrive in the order they were asked for.
    if (!payload || payload.query !== fileMentionQuery || !typeaheadState.open || typeaheadState.kind !== 'file') {
      return;
    }
    var files = Array.isArray(payload.files) ? payload.files : [];
    typeaheadState.items = files.slice(0, 20).map(function (file) {
      var name = file.split('/').pop() || file;
      return { name: name, detail: file, insert: '@' + file, attachPath: file };
    });
    typeaheadState.index = 0;
    renderTypeahead();
  }

  /** True when the key was consumed by the open list. */
  function handleTypeaheadKey(event) {
    if (!typeaheadState.open) { return false; }
    if (event.key === 'Escape') { closeTypeahead(); return true; }
    if (event.key === 'ArrowDown') { moveTypeahead(1); return true; }
    if (event.key === 'ArrowUp') { moveTypeahead(-1); return true; }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (typeaheadState.items.length === 0) { return false; }
      acceptTypeahead();
      return true;
    }
    return false;
  }

  promptInput.addEventListener('input', refreshTypeahead);
  promptInput.addEventListener('input', renderContextMeter);
  promptInput.addEventListener('click', refreshTypeahead);
  promptInput.addEventListener('blur', function () { setTimeout(closeTypeahead, 120); });

  promptInput.addEventListener('keydown', function (event) {
    if (event.isComposing) {
      return;
    }

    // The open list owns these keys first: Enter picks a suggestion rather than
    // sending, and the arrows move the highlight rather than the prompt history.
    if (handleTypeaheadKey(event)) {
      event.preventDefault();
      return;
    }

    if (!event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (event.key === 'ArrowUp' && canNavigatePromptHistory(-1) && navigatePromptHistory(-1)) {
        event.preventDefault();
        return;
      }
      if (event.key === 'ArrowDown' && canNavigatePromptHistory(1) && navigatePromptHistory(1)) {
        event.preventDefault();
        return;
      }
    }

    if (event.key === 'Enter' && event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      insertComposerTextAtSelection('\n');
      return;
    }

    if (event.key === 'Enter' && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      submitPrompt('new-chat');
      return;
    }

    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey) {
      event.preventDefault();
      submitPrompt('steer');
      return;
    }

    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      submitPrompt();
    }
  });

  promptInput.addEventListener('input', function () {
    if (suppressPromptHistoryReset) {
      return;
    }
    resetPromptHistoryNavigation(promptInput.value);
  });

  if (transcript) {
    transcript.addEventListener('scroll', function () {
      syncTranscriptAutoScrollPreference();
    });
  }

  if (brandTitle) {
    brandTitle.addEventListener('click', function () {
      vscode.postMessage({ type: 'openSettings' });
    });
  }
  if (brandProject) {
    brandProject.addEventListener('click', function () {
      vscode.postMessage({ type: 'openProjectDashboard' });
    });
  }
  clearConversation.addEventListener('click', function () {
    vscode.postMessage({ type: 'clearConversation' });
  });
  copyTranscript.addEventListener('click', function () {
    vscode.postMessage({ type: 'copyTranscript' });
  });
  saveTranscript.addEventListener('click', function () {
    vscode.postMessage({ type: 'saveTranscript' });
  });
  createSession.addEventListener('click', function () {
    vscode.postMessage({ type: 'createSession' });
  });
  attachFiles.addEventListener('click', function () {
    vscode.postMessage({ type: 'pickAttachments' });
  });
  attachSelection.addEventListener('click', function () {
    vscode.postMessage({ type: 'attachEditorSelection' });
  });

  attachProblems.addEventListener('click', function () {
    vscode.postMessage({ type: 'attachProblems' });
  });

  attachOpenFiles.addEventListener('click', function () {
    vscode.postMessage({ type: 'attachOpenFiles' });
  });
  clearAttachments.addEventListener('click', function () {
    vscode.postMessage({ type: 'clearAttachments' });
  });
  if (toggleAutopilotBtn) {
    toggleAutopilotBtn.addEventListener('click', function () {
      vscode.postMessage({ type: 'selectApprovalMode' });
    });
  }
  sendMode.addEventListener('change', function () {
    applyComposerModePreference(sendMode.value, { clearQueuedMode: true });
    updateComposerAvailability();
  });
  if (pendingRunReviewBar) {
    pendingRunReviewBar.addEventListener('click', function () {
      setPendingRunReviewFlyoutOpen(!pendingRunReviewFlyoutOpen);
    });
    pendingRunReviewBar.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        setPendingRunReviewFlyoutOpen(!pendingRunReviewFlyoutOpen);
      }
    });
  }

  var dropTargets = [dropHint, promptInput, composerShell];
  for (var di = 0; di < dropTargets.length; di++) {
    (function (target) {
      target.addEventListener('dragover', function (event) {
        event.preventDefault();
        setDropState(true);
      });
      target.addEventListener('dragleave', function () {
        setDropState(false);
      });
      target.addEventListener('drop', async function (event) {
        event.preventDefault();
        setDropState(false);
        var importedItems = await collectImportedItemsFromTransfer(event.dataTransfer);
        if (importedItems.length > 0) {
          vscode.postMessage({ type: 'ingestPromptMedia', payload: { items: importedItems } });
          return;
        }
        var droppedItems = collectDroppedItems(event);
        if (droppedItems.length > 0) {
          vscode.postMessage({ type: 'addDroppedItems', payload: droppedItems });
        }
      });
    })(dropTargets[di]);
  }

  promptInput.addEventListener('paste', async function (event) {
    var importedItems = await collectImportedItemsFromTransfer(event.clipboardData, { includePlainText: false });
    if (importedItems.length === 0) {
      return;
    }

    event.preventDefault();
    vscode.postMessage({ type: 'ingestPromptMedia', payload: { items: importedItems } });
  });

  window.addEventListener('message', function (event) {
    var message = event.data;
    if (!message || typeof message.type !== 'string') {
      return;
    }

    if (message.type === 'state') {
      var state = message.payload || {};
      latestState = state;
      isBusy = Boolean(state.busy);
      var activeModels = Array.isArray(state.streamingModels) ? state.streamingModels : [];
      setCurrentStatusModel(isBusy ? activeModels[activeModels.length - 1] : undefined);
      if (typeof state.chatFontScale === 'number' && state.chatFontScale !== chatFontScale) {
        chatFontScale = normalizeChatFontScale(state.chatFontScale);
        applyChatFontScale();
        persistUiState();
      }
      if (typeof state.composerMode === 'string' && state.composerMode.length > 0) {
        applyComposerModePreference(state.composerMode, { clearQueuedMode: false });
      } else {
        applyComposerModePreference(getStatusDrivenComposerMode(), { clearQueuedMode: false });
      }
      if (typeof state.composerDraft === 'string' && state.composerDraft.length > 0) {
        promptInput.value = state.composerDraft;
        resetPromptHistoryNavigation(state.composerDraft);
        setStatusText('Loaded a Project Dashboard prompt. Review it, then send when ready.');
        focusPromptInputAtEnd({ force: true });
      }
      var standaloneRuns = renderSessions(state.sessions, state.selectedSessionId, state.projectRuns, state.selectedRunId || (state.selectedRun ? state.selectedRun.id : undefined), state.busySessionId);
      renderRuns(standaloneRuns, state.selectedRunId || (state.selectedRun ? state.selectedRun.id : undefined));
      renderPendingApprovals(state.pendingToolApprovals);
      renderLoopDecision(state.pendingLoopDecision);
      renderGuideChoice(state.pendingGuideChoice);
      renderPendingRunReview(state.pendingRunReview, state.selectedRunId || (state.selectedRun ? state.selectedRun.id : undefined));
      renderAttachments(state.attachments);
      renderOpenFiles(state.openFiles);
      renderRecoveryNotice(state.recoveryNotice);
      if (toggleAutopilotBtn) {
        var approvalMode = state.approvalMode || (state.autopilotEnabled ? 'bypass' : 'ask');
        var modeLabel = approvalMode === 'accept-edits' ? 'Accept edits'
          : approvalMode === 'auto' ? 'Auto' : approvalMode === 'bypass' ? 'Bypass' : 'Ask';
        var approvalModeLabel = document.getElementById('approvalModeLabel');
        if (approvalModeLabel) { approvalModeLabel.textContent = modeLabel; }
        toggleAutopilotBtn.dataset.approvalMode = approvalMode;
        toggleAutopilotBtn.title = 'Approvals: ' + modeLabel + ' — choose Ask, Accept edits, Auto (model-reviewed), or Bypass';
        toggleAutopilotBtn.setAttribute('aria-label', toggleAutopilotBtn.title);
      }

      if (brandProject) {
        var projectName = state.projectName || '';
        brandProject.textContent = projectName;
        brandProject.title = 'Open the Project Dashboard for ' + projectName;
        brandProject.classList.toggle('hidden', !projectName);
        if (brandSeparator) {
          brandSeparator.classList.toggle('hidden', !projectName);
        }
      }

      var isRun = state.activeSurface === 'run';
      transcript.classList.toggle('hidden', isRun);
      // The frame collapses to the activity strip during a run rather than
      // holding an empty box open beside the inspector.
      chatSurface.classList.toggle('run-mode', isRun);
      runInspector.classList.toggle('hidden', !isRun);
      updateComposerAvailability();
      clearConversation.disabled = isRun;
      if (runContextBanner) {
        runContextBanner.classList.toggle('hidden', !isRun);
      }
      panelTitle.textContent = isRun
        ? (state.selectedRun ? state.selectedRun.goal : 'Autonomous Run')
        : (((state.sessions || []).find(function (s) { return s.id === state.selectedSessionId; }) || {}).title || 'AtlasMind Chat');
      panelSubtitle.textContent = isRun
        ? 'Inspect live sub-agent activity here, then open the Project Run Center to pause, approve, or resume batches.'
        : 'Persistent workspace chat threads with direct access to recent autonomous runs.';
      setComposerHintContent(isRun ? 'run' : (isBusy ? 'busy' : 'idle'));
      renderModelPinButton();
      renderContextMeter();

      if (isRun) {
        renderRunInspector(state.selectedRun);
      } else {
        renderTranscriptDelta(state.transcript, isBusy, state.selectedMessageId, state.projectRuns, state.selectedRun, state.busyAssistantMessageId, state.streamingThought, state.streamingModels);
        if (isSearchMode && lastSearchQuery) {
          clearSearchHighlights();
          searchResults = collectSearchMatches(lastSearchQuery);
          if (searchResults.length > 0) {
            currentSearchIndex = Math.min(currentSearchIndex, searchResults.length - 1);
          } else {
            currentSearchIndex = 0;
          }
          renderTranscriptWithSearch();
        }
        if (!isBusy) {
          scheduleComposerFocusRestore();
        }
      }
      return;
    }

    if (message.type === 'transcriptReady') {
      var spoken = message.payload && typeof message.payload.text === 'string' ? message.payload.text : '';
      if (spoken) {
        insertComposerTextAtSelection(spoken);
        promptInput.focus();
      }
      return;
    }

    if (message.type === 'crossSessionSearchResults') {
      renderCrossSessionResults(message.payload);
      return;
    }

    if (message.type === 'fileMentions') {
      applyFileMentions(message.payload);
      return;
    }

    if (message.type === 'status') {
      const payload = typeof message.payload === 'string' ? message.payload : '';

      const toolExecData = parseToolExecutionMessage(payload);
      if (toolExecData) {
        const displayText = (toolExecData.humanReadable || ('Tool round ' + toolExecData.data.round)).trim();
        setStatusText(displayText);
      } else {
        setStatusText(payload);
      }
      return;
    }

    if (message.type === 'busy') {
      var busyPayload = message.payload;
      var busy = Boolean(typeof busyPayload === 'object' && busyPayload !== null ? busyPayload.busy : busyPayload);
      var busySessionId = typeof busyPayload === 'object' && busyPayload !== null && typeof busyPayload.sessionId === 'string'
        ? busyPayload.sessionId
        : (latestState && typeof latestState.busySessionId === 'string' ? latestState.busySessionId : undefined);
      isBusy = busy && (!latestState || !busySessionId || latestState.selectedSessionId === busySessionId);
      if (!isBusy) {
        stopRequested = false;
      }
      applyComposerModePreference(getStatusDrivenComposerMode(), { clearQueuedMode: true });
      renderTranscriptFromLatestState();
      updateComposerAvailability();
      if (latestState) {
        setComposerHintContent(latestState.activeSurface === 'run' ? 'run' : (busy ? 'busy' : 'idle'));
      }
      if (!busy) {
        scheduleComposerFocusRestore();
      }
    }

    if (message.type === 'showAiInstructionNudge') {
      var nudge = document.getElementById('aiInstructionNudge');
      var detail = document.getElementById('aiInstructionNudgeDetail');
      if (nudge) {
        if (detail && message.payload && message.payload.files) {
          detail.textContent = ' Found: ' + message.payload.files + ". Sync them so AtlasMind knows your project's rules and policies.";
        }
        nudge.classList.remove('hidden');
      }
    }

    if (message.type === 'hideAiInstructionNudge') {
      var nudgeEl = document.getElementById('aiInstructionNudge');
      if (nudgeEl) {
        nudgeEl.classList.add('hidden');
      }
    }

    if (message.type === 'resetSyncButton') {
      var syncBtnEl = document.getElementById('syncAiInstructions');
      if (syncBtnEl) {
        syncBtnEl.disabled = false;
        syncBtnEl.textContent = 'Sync Now';
      }
    }
  });

  var syncAiBtn = document.getElementById('syncAiInstructions');
  var dismissNudgeBtn = document.getElementById('dismissAiInstructionNudge');
  if (syncAiBtn) {
    syncAiBtn.addEventListener('click', function () {
      vscode.postMessage({ type: 'syncAiInstructions' });
      syncAiBtn.disabled = true;
      syncAiBtn.textContent = 'Syncing…';
    });
  }
  if (dismissNudgeBtn) {
    dismissNudgeBtn.addEventListener('click', function () {
      vscode.postMessage({ type: 'dismissAiInstructionNudge' });
    });
  }

  // Tell the host we are loaded and listening. The host replies with a full
  // `state` message, so a surface that missed the host's initial push (e.g. the
  // sidebar view, which VS Code re-resolves from scratch each time it is shown)
  // never sits stuck on the static "no sessions / Ready." markup.
  vscode.postMessage({ type: 'ready' });

  window.__atlasChatSearchBridge = {
    getLatestState: function () {
      return latestState;
    },
    getIsSearchMode: function () {
      return isSearchMode;
    },
    getStatusElement: function () {
      return status;
    },
    setStatusText: function (text) {
      setStatusText(text);
    },
    getTranscriptElement: function () {
      return transcript;
    },
  };
})();

// --- Search navigation and highlighting ---
let searchResults = [];
let currentSearchIndex = 0;
let lastSearchQuery = '';

function clearSearchHighlights() {
  var bridge = window.__atlasChatSearchBridge;
  var transcriptElement = bridge && bridge.getTranscriptElement ? bridge.getTranscriptElement() : undefined;
  if (!transcriptElement) {
    return;
  }

  var selectedMessages = transcriptElement.querySelectorAll('.chat-message.selected-message');
  selectedMessages.forEach(function (messageNode) {
    messageNode.classList.remove('selected-message');
  });

  var marks = transcriptElement.querySelectorAll('mark.search-highlight, mark.search-highlight-active');
  marks.forEach(function (mark) {
    var parent = mark.parentNode;
    if (!parent) {
      return;
    }
    parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
    parent.normalize();
  });
}

function collectSearchMatches(query) {
  var matches = [];
  var safeQuery = String(query || '').trim();
  var bridge = window.__atlasChatSearchBridge;
  var transcriptElement = bridge && bridge.getTranscriptElement ? bridge.getTranscriptElement() : undefined;
  if (!safeQuery || !transcriptElement) {
    return matches;
  }

  var matcher = new RegExp(escapeRegExp(safeQuery), 'gi');
  var contentNodes = transcriptElement.querySelectorAll('.chat-message[data-entry-id] .chat-content');
  contentNodes.forEach(function (container) {
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node || !node.nodeValue || !node.nodeValue.trim()) {
          return NodeFilter.FILTER_REJECT;
        }
        var parentName = node.parentNode && node.parentNode.nodeName;
        if (parentName === 'SCRIPT' || parentName === 'STYLE' || parentName === 'MARK') {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    var textNodes = [];
    var current;
    while ((current = walker.nextNode())) {
      textNodes.push(current);
    }

    textNodes.forEach(function (node) {
      var text = node.nodeValue || '';
      matcher.lastIndex = 0;
      if (!matcher.test(text)) {
        return;
      }

      matcher.lastIndex = 0;
      var fragment = document.createDocumentFragment();
      var lastIndex = 0;
      var result;
      while ((result = matcher.exec(text)) !== null) {
        if (result.index > lastIndex) {
          fragment.appendChild(document.createTextNode(text.slice(lastIndex, result.index)));
        }
        var mark = document.createElement('mark');
        mark.className = 'search-highlight';
        mark.textContent = result[0];
        fragment.appendChild(mark);
        matches.push(mark);
        lastIndex = result.index + result[0].length;
      }
      if (lastIndex < text.length) {
        fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
      }
      if (node.parentNode) {
        node.parentNode.replaceChild(fragment, node);
      }
    });
  });

  return matches;
}

function centerSearchResult(mark) {
  if (!mark) {
    return;
  }

  var bridge = window.__atlasChatSearchBridge;
  var transcriptElement = bridge && bridge.getTranscriptElement ? bridge.getTranscriptElement() : undefined;
  if (!transcriptElement) {
    return;
  }

  var messageNode = typeof mark.closest === 'function' ? mark.closest('.chat-message') : undefined;
  if (messageNode && messageNode.classList) {
    var previousSelected = transcriptElement.querySelectorAll('.chat-message.selected-message');
    previousSelected.forEach(function (node) {
      if (node !== messageNode) {
        node.classList.remove('selected-message');
      }
    });
    messageNode.classList.add('selected-message');
  }

  var transcriptRect = transcriptElement.getBoundingClientRect();
  var markRect = mark.getBoundingClientRect();
  var nextTop = transcriptElement.scrollTop + (markRect.top - transcriptRect.top) - (transcriptElement.clientHeight / 2) + (markRect.height / 2);
  transcriptElement.scrollTo({ top: Math.max(0, nextTop), behavior: 'smooth' });
}

function renderTranscriptWithSearch() {
  var bridge = window.__atlasChatSearchBridge;
  if (!bridge || !bridge.getIsSearchMode || !bridge.getIsSearchMode()) {
    return;
  }

  var searchBtn = document.getElementById('searchButton');
  var prevBtn = document.getElementById('searchPrevBtn');
  var nextBtn = document.getElementById('searchNextBtn');

  searchResults.forEach(function (mark) {
    if (mark && mark.classList) {
      mark.classList.remove('search-highlight-active');
    }
  });

  var activeMark = searchResults.length > 0 ? searchResults[currentSearchIndex] : undefined;
  if (activeMark && activeMark.classList) {
    activeMark.classList.add('search-highlight-active');
    centerSearchResult(activeMark);
  }

  if (searchBtn) {
    searchBtn.disabled = false;
    searchBtn.textContent = searchResults.length > 0
      ? 'Search (' + (currentSearchIndex + 1) + '/' + searchResults.length + ')'
      : 'Search';
  }
  if (prevBtn) {
    prevBtn.classList.toggle('hidden', searchResults.length <= 1);
    prevBtn.disabled = searchResults.length <= 1;
  }
  if (nextBtn) {
    nextBtn.classList.toggle('hidden', searchResults.length <= 1);
    nextBtn.disabled = searchResults.length <= 1;
  }

  var searchStatusText = searchResults.length > 0
    ? 'Showing result ' + (currentSearchIndex + 1) + ' of ' + searchResults.length + ' for "' + lastSearchQuery + '".'
    : 'No matches found for "' + lastSearchQuery + '".';
  if (bridge && bridge.setStatusText && lastSearchQuery) {
    bridge.setStatusText(searchStatusText);
  } else {
    var statusElement = bridge && bridge.getStatusElement ? bridge.getStatusElement() : document.getElementById('status');
    if (statusElement && lastSearchQuery) {
      statusElement.textContent = searchStatusText;
    }
  }
}


function escapeRegExp(string) {
  return String(string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
