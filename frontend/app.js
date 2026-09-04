(() => {
	const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
	const MAX_BACKOFF_MS = 30 * 60 * 1000;
	const UI_STORAGE_KEY = "starchaser:uiState";
	const DEFAULT_PAGE_SIZE = 25;
	const QUICK_FILTER_LANG_LIMIT = 6;
	const VIRTUALIZE_LENGTH_THRESHOLD = 500;
	const VIRTUAL_WINDOW = 40;
	const VIRTUAL_OVERSCAN = 10;
	const PAGE_CACHE_LIMIT = 3;
	const perfApi = window.performance || null;
	const perfParams = new URLSearchParams(window.location.search);
	const PERF_DEBUG_ENABLED = perfParams.get("debug") === "perf";
	const BASE_PATH = (window.__HOSHI_PREFIX__ || "").replace(/\/+$/, "");

	function withBasePath(path) {
		const normalizedPath = path.startsWith("/") ? path : `/${path}`;
		if (!BASE_PATH) {
			return normalizedPath;
		}
		if (normalizedPath === "/") {
			return BASE_PATH;
		}
		return `${BASE_PATH}${normalizedPath}`;
	}

	let fetchImpl = window.fetch.bind(window);
	let refreshTimer = null;
	let backoffMs = REFRESH_INTERVAL_MS;
	let isFetching = false;
	let lastSyncedAt = null;
	const pageCache = new Map();
	const etagCache = new Map();
	let cacheSignature = "";
	let currentFilterSignature = "";
	let optionsEtag = null;
	let searchDebounce = null;
	const virtualState = {
		enabled: false,
		items: [],
		startIndex: 0,
		endIndex: 0,
		itemHeight: 320,
		listOffset: 0,
		listenersAttached: false,
		statusTimer: null,
	};

	function logPerf(message, extra = undefined) {
		if (!PERF_DEBUG_ENABLED) {
			return;
		}
		if (extra !== undefined) {
			console.info(`[perf] ${message}`, extra);
		} else {
			console.info(`[perf] ${message}`);
		}
	}

	function markPerf(label) {
		if (!PERF_DEBUG_ENABLED || !perfApi || typeof perfApi.mark !== "function") {
			return;
		}
		try {
			perfApi.mark(label);
		} catch (err) {
			console.warn("perf mark failed", label, err);
		}
	}

	function measurePerf(name, start, end) {
		if (
			!PERF_DEBUG_ENABLED ||
			!perfApi ||
			typeof perfApi.measure !== "function"
		) {
			return;
		}
		try {
			perfApi.measure(name, start, end);
			const entries = perfApi.getEntriesByName(name);
			const entry = entries[entries.length - 1];
			if (entry) {
				logPerf(`${name}: ${entry.duration.toFixed(1)}ms`);
			}
		} catch (err) {
			console.warn("perf measure failed", name, err);
		}
	}

	function clearPerfMeasures(name) {
		if (
			!PERF_DEBUG_ENABLED ||
			!perfApi ||
			typeof perfApi.clearMeasures !== "function"
		) {
			return;
		}
		try {
			perfApi.clearMeasures(name);
		} catch (err) {
			console.warn("perf clear failed", name, err);
		}
	}

	const dom = {
		searchInput: document.getElementById("search-input"),
		languageFilter: document.getElementById("language-filter"),
		activityFilter: document.getElementById("activity-filter"),
		statusLine: document.getElementById("status-line"),
		errorBanner: document.getElementById("error-banner"),
		errorMessage: document.getElementById("error-message"),
		retryButton: document.getElementById("retry-button"),
		list: document.getElementById("star-list"),
		quickFilters: document.getElementById("quick-filters"),
		userFilterBanner: document.getElementById("user-filter-banner"),
		userFilterLabel: document.getElementById("user-filter-label"),
		userFilterClear: document.getElementById("user-filter-clear"),
		pagination: document.getElementById("pagination"),
		paginationInfo: document.getElementById("pagination-info"),
		pagePrev: document.getElementById("page-prev"),
		pageNext: document.getElementById("page-next"),
		shortcutModal: document.getElementById("shortcut-modal"),
		shortcutClose: document.getElementById("shortcut-close"),
		virtualStatus: document.getElementById("virtual-status"),
	};

	const state = {
		items: [],
		search: "",
		language: "all",
		activity: "all",
		page: 1,
		pageSize: DEFAULT_PAGE_SIZE,
		userMode: "none", // none | pin | exclude
		userValue: null,
		quickFilters: {
			languages: [],
		},
		pageMeta: null,
		filterOptions: {
			languages: [],
			activity: [],
		},
		renderSource: "network",
		firstListPaintRecorded: false,
	};

	markPerf("bootstrap:init");

	function noteFirstListPaint(kind) {
		if (state.firstListPaintRecorded) {
			return;
		}
		state.firstListPaintRecorded = true;
		const label = `render:first:${kind}`;
		markPerf(label);
		measurePerf(`time-to-${kind}`, "bootstrap:init", label);
		logPerf("first list render", {
			kind,
			page: state.page,
			source: state.renderSource,
		});
	}

	const tierLabels = {
		high: "High activity",
		medium: "Medium activity",
		low: "Low activity",
		unknown: "Unclassified",
	};

	function loadUiSnapshot() {
		let snapshot = {};
		try {
			const raw = window.localStorage.getItem(UI_STORAGE_KEY);
			if (raw) {
				snapshot = JSON.parse(raw);
			}
		} catch (err) {
			console.warn("Failed to parse stored UI state", err);
		}

		const params = new URLSearchParams(window.location.search);
		if (params.has("q")) {
			snapshot.search = params.get("q");
		}
		if (params.has("lang")) {
			snapshot.language = params.get("lang");
		}
		if (params.has("activity")) {
			snapshot.activity = params.get("activity");
		}
		if (params.has("page")) {
			const parsed = Number.parseInt(params.get("page"), 10);
			if (Number.isFinite(parsed) && parsed > 0) {
				snapshot.page = parsed;
			}
		}
		if (params.has("pageSize")) {
			const parsed = Number.parseInt(params.get("pageSize"), 10);
			if (Number.isFinite(parsed) && parsed > 0) {
				snapshot.pageSize = parsed;
			}
		}
		if (params.has("user")) {
			snapshot.userValue = params.get("user");
		}
		if (params.has("userMode")) {
			snapshot.userMode = params.get("userMode");
		}
		return snapshot;
	}

	function applySnapshot(snapshot) {
		state.search = typeof snapshot.search === "string" ? snapshot.search : "";
		state.language = snapshot.language || "all";
		state.activity = snapshot.activity || "all";

		const sizeCandidate = snapshot.pageSize;
		if (Number.isInteger(sizeCandidate) && sizeCandidate > 0) {
			state.pageSize = sizeCandidate;
		} else {
			state.pageSize = DEFAULT_PAGE_SIZE;
		}

		const pageCandidate = snapshot.page;
		if (Number.isInteger(pageCandidate) && pageCandidate > 0) {
			state.page = pageCandidate;
		} else {
			state.page = 1;
		}

		if (snapshot.userMode === "pin" || snapshot.userMode === "exclude") {
			state.userMode = snapshot.userMode;
			state.userValue = snapshot.userValue || null;
		} else {
			state.userMode = "none";
			state.userValue = null;
		}
	}

	function snapshotFromState() {
		return {
			search: state.search,
			language: state.language,
			activity: state.activity,
			page: state.page,
			pageSize: state.pageSize,
			userMode: state.userMode,
			userValue: state.userValue,
		};
	}

	function persistUiState() {
		const snapshot = { ...snapshotFromState(), page: 1 };
		try {
			window.localStorage.setItem(UI_STORAGE_KEY, JSON.stringify(snapshot));
		} catch (err) {
			console.warn("Failed to persist UI state", err);
		}
	}

	function syncUrl() {
		const params = new URLSearchParams();
		const trimmedSearch = state.search.trim();
		if (trimmedSearch) {
			params.set("q", trimmedSearch);
		}
		if (state.language !== "all") {
			params.set("lang", state.language);
		}
		if (state.activity !== "all") {
			params.set("activity", state.activity);
		}
		if (state.page > 1) {
			params.set("page", String(state.page));
		}
		if (state.pageSize !== DEFAULT_PAGE_SIZE) {
			params.set("pageSize", String(state.pageSize));
		}
		if (state.userMode !== "none" && state.userValue) {
			params.set("user", state.userValue);
			params.set("userMode", state.userMode);
		}

		const query = params.toString();
		const newUrl = `${window.location.pathname}${query ? `?${query}` : ""}`;
		window.history.replaceState(null, "", newUrl);
	}

	function computeFilterSignature(overrides = {}) {
		const searchValue =
			typeof overrides.search === "string" ? overrides.search : state.search;
		const languageValue = overrides.language ?? state.language;
		const activityValue = overrides.activity ?? state.activity;
		const pageSizeValue = overrides.pageSize ?? state.pageSize;
		const userModeValue = overrides.userMode ?? state.userMode;
		const userValue = overrides.userValue ?? state.userValue;
		return JSON.stringify({
			search: searchValue.trim().toLowerCase(),
			language: languageValue,
			activity: activityValue,
			pageSize: pageSizeValue,
			userMode: userModeValue,
			userValue:
				userModeValue === "pin" || userModeValue === "exclude" ? userValue : "",
		});
	}

	function resetPaginationCachesIfNeeded(providedSignature = null) {
		const nextSignature = providedSignature ?? computeFilterSignature();
		if (nextSignature !== currentFilterSignature) {
			currentFilterSignature = nextSignature;
			cacheSignature = nextSignature;
			pageCache.clear();
			etagCache.clear();
		}
	}

	function getUserModeParam(mode) {
		if (mode === "pin" || mode === "exclude") {
			return mode;
		}
		return "all";
	}

	function buildApiQuery(overrides = {}) {
		const params = new URLSearchParams();
		const searchValue =
			typeof overrides.search === "string" ? overrides.search : state.search;
		const trimmedSearch = searchValue.trim();
		if (trimmedSearch) {
			params.set("q", trimmedSearch);
		}
		const languageValue = overrides.language ?? state.language;
		if (languageValue && languageValue !== "all") {
			params.set("language", languageValue);
		}
		const activityValue = overrides.activity ?? state.activity;
		if (activityValue && activityValue !== "all") {
			params.set("activity", activityValue);
		}
		const userModeValue = overrides.userMode ?? state.userMode;
		const normalizedMode = getUserModeParam(userModeValue);
		params.set("user_mode", normalizedMode);
		const userValue = overrides.userValue ?? state.userValue;
		if (normalizedMode !== "all" && userValue) {
			params.set("user", userValue);
		}
		params.set("sort", "newest");
		params.set("page", String(overrides.page ?? state.page));
		params.set("page_size", String(overrides.pageSize ?? state.pageSize));
		return params;
	}

	function storePageCacheEntry(pageNumber, rawItems, meta) {
		if (cacheSignature !== currentFilterSignature) {
			cacheSignature = currentFilterSignature;
			pageCache.clear();
		}
		pageCache.set(pageNumber, { rawItems, meta });
		prunePageCache();
	}

	function getCachedPageEntry(pageNumber) {
		if (cacheSignature !== currentFilterSignature) {
			return null;
		}
		return pageCache.get(pageNumber) ?? null;
	}

	function prunePageCache() {
		if (pageCache.size <= PAGE_CACHE_LIMIT) {
			return;
		}
		const pages = Array.from(pageCache.keys());
		pages.sort((a, b) => {
			const distA = Math.abs(a - state.page);
			const distB = Math.abs(b - state.page);
			if (distA === distB) {
				return a - b;
			}
			return distA - distB;
		});
		while (pageCache.size > PAGE_CACHE_LIMIT && pages.length > 0) {
			const removed = pages.pop();
			if (typeof removed === "number") {
				pageCache.delete(removed);
			}
		}
	}

	function setStatus(message) {
		if (!dom.statusLine) {
			return;
		}
		if (message) {
			dom.statusLine.textContent = message;
			dom.statusLine.hidden = false;
		} else {
			dom.statusLine.textContent = "";
			dom.statusLine.hidden = true;
		}
	}

	function showError(message) {
		dom.errorMessage.textContent = message;
		dom.errorBanner.setAttribute("aria-hidden", "false");
		dom.retryButton.disabled = false;
	}

	function clearError() {
		dom.errorMessage.textContent = "";
		dom.errorBanner.setAttribute("aria-hidden", "true");
		dom.retryButton.disabled = false;
	}

	function scheduleNextFetch(delayMs) {
		if (refreshTimer !== null) {
			window.clearTimeout(refreshTimer);
		}
		refreshTimer = window.setTimeout(
			() => loadPage(state.page, { manual: false }),
			delayMs,
		);
	}

	function populateFilters() {
		const sortedLangs = getLanguageOptions();
		dom.languageFilter.innerHTML = '<option value="all">All languages</option>';
		for (const lang of sortedLangs) {
			const option = document.createElement("option");
			option.value = lang;
			option.textContent = lang;
			dom.languageFilter.appendChild(option);
		}
		if (!sortedLangs.includes(state.language)) {
			state.language = "all";
		}
		dom.languageFilter.value = state.language;

		const sortedTiers = getActivityOptions();
		dom.activityFilter.innerHTML =
			'<option value="all">All activity levels</option>';
		for (const tier of sortedTiers) {
			const option = document.createElement("option");
			option.value = tier;
			option.textContent = tierLabels[tier] ?? tier;
			dom.activityFilter.appendChild(option);
		}
		if (!sortedTiers.includes(state.activity)) {
			state.activity = "all";
		}
		dom.activityFilter.value = state.activity;
	}

	function getLanguageOptions() {
		if (state.filterOptions.languages.length > 0) {
			return state.filterOptions.languages
				.map((entry) => entry.name)
				.filter(Boolean);
		}
		const languages = new Set();
		for (const item of state.items) {
			if (item.repo_language) {
				languages.add(item.repo_language);
			}
		}
		return Array.from(languages).sort((a, b) => a.localeCompare(b));
	}

	function getActivityOptions() {
		if (state.filterOptions.activity.length > 0) {
			return state.filterOptions.activity
				.map((entry) => entry.tier)
				.filter(Boolean);
		}
		const tiers = new Set();
		for (const item of state.items) {
			if (item.normalizedTier) {
				tiers.add(item.normalizedTier);
			}
		}
		return Array.from(tiers).sort();
	}

	function computeQuickFilters() {
		let languages;
		if (state.filterOptions.languages.length > 0) {
			languages = state.filterOptions.languages
				.map((entry) => ({ lang: entry.name, count: entry.count }))
				.filter((entry) => entry.lang)
				.sort((a, b) => b.count - a.count)
				.slice(0, QUICK_FILTER_LANG_LIMIT);
		} else {
			const languageCounts = new Map();
			for (const item of state.items) {
				if (item.repo_language) {
					languageCounts.set(
						item.repo_language,
						(languageCounts.get(item.repo_language) || 0) + 1,
					);
				}
			}
			languages = Array.from(languageCounts.entries())
				.sort((a, b) => b[1] - a[1])
				.slice(0, QUICK_FILTER_LANG_LIMIT)
				.map(([lang, count]) => ({ lang, count }));
		}
		state.quickFilters.languages = languages;
	}

	function renderQuickFilters() {
		const container = dom.quickFilters;
		container.replaceChildren();

		const fragment = document.createDocumentFragment();

		const addChip = (label, handler, options = {}) => {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "quick-filter-chip";
			button.textContent = label;
			if (options.active) {
				button.classList.add("is-active");
			}
			if (options.title) {
				button.title = options.title;
			}
			button.addEventListener("click", handler);
			fragment.appendChild(button);
		};

		if (state.quickFilters.languages.length > 0) {
			const groupLabel = document.createElement("span");
			groupLabel.className = "quick-filter-label";
			groupLabel.textContent = "Top languages:";
			fragment.appendChild(groupLabel);
			for (const entry of state.quickFilters.languages) {
				addChip(
					entry.lang,
					() => {
						state.language = entry.lang;
						dom.languageFilter.value = state.language;
						requestFilterUpdate();
					},
					{
						active: state.language === entry.lang,
						title: `Filter by ${entry.lang}`,
					},
				);
			}
			addChip(
				"All",
				() => {
					state.language = "all";
					dom.languageFilter.value = state.language;
					requestFilterUpdate();
				},
				{ active: state.language === "all", title: "Show all languages" },
			);
		}

		const activityChips = ["high", "medium", "low"];
		const availableActivity = new Set(getActivityOptions());
		if (activityChips.some((tier) => availableActivity.has(tier))) {
			const groupLabel = document.createElement("span");
			groupLabel.className = "quick-filter-label";
			groupLabel.textContent = "Activity:";
			fragment.appendChild(groupLabel);
			for (const tier of activityChips) {
				addChip(
					tierLabels[tier] ?? tier,
					() => {
						state.activity = tier;
						dom.activityFilter.value = state.activity;
						requestFilterUpdate();
					},
					{
						active: state.activity === tier,
						title: `Filter ${tierLabels[tier] ?? tier}`,
					},
				);
			}
			addChip(
				"All",
				() => {
					state.activity = "all";
					dom.activityFilter.value = state.activity;
					requestFilterUpdate();
				},
				{ active: state.activity === "all", title: "Show all activity" },
			);
		}

		if (fragment.childElementCount > 0) {
			container.appendChild(fragment);
			container.hidden = false;
		} else {
			container.hidden = true;
		}
	}

	function renderUserBanner() {
		if (state.userMode === "none" || !state.userValue) {
			dom.userFilterBanner.hidden = true;
			return;
		}
		const modeText =
			state.userMode === "pin"
				? `Showing only stars from ${state.userValue}`
				: `Hiding stars from ${state.userValue}`;
		dom.userFilterLabel.textContent = modeText;
		dom.userFilterBanner.hidden = false;
	}

	function renderPagination() {
		const meta = state.pageMeta;
		if (!meta) {
			dom.pagination.hidden = true;
			return;
		}
		const totalCount =
			typeof meta.total === "number" ? meta.total : state.items.length;
		const totalPages = Math.max(
			1,
			Math.ceil(totalCount / (meta.page_size || state.pageSize || 1)),
		);
		if (totalPages <= 1) {
			dom.pagination.hidden = true;
			return;
		}
		const currentPage = meta.page || state.page;
		dom.paginationInfo.textContent = `Page ${currentPage.toLocaleString()} of ${totalPages.toLocaleString()}`;
		dom.pagePrev.disabled = !meta.has_prev || isFetching;
		dom.pageNext.disabled = !meta.has_next || isFetching;
		dom.pagination.hidden = false;
	}

	function renderList(items) {
		if (!dom.list) {
			return;
		}
		if (shouldVirtualizeList(items)) {
			enableVirtualScroll(items);
		} else {
			disableVirtualScroll();
			renderFullList(items);
		}
	}

	function renderFullList(items) {
		const list = dom.list;
		list.replaceChildren();
		if (items.length === 0) {
			list.appendChild(createEmptyStateItem());
			return;
		}
		for (const item of items) {
			list.appendChild(createCardElement(item));
		}
		noteFirstListPaint("full");
	}

	function formatRelativeTime(ms) {
		if (!ms) {
			return "";
		}
		const diff = Date.now() - ms;
		const minute = 60 * 1000;
		const hour = 60 * minute;
		const day = 24 * hour;
		if (diff < hour) {
			const value = Math.max(1, Math.round(diff / minute));
			return `${value} min ago`;
		}
		if (diff < day) {
			const value = Math.round(diff / hour);
			return value === 1 ? "1 hour ago" : `${value} hours ago`;
		}
		if (diff < 30 * day) {
			const value = Math.round(diff / day);
			return value === 1 ? "yesterday" : `${value} days ago`;
		}
		return new Date(ms).toLocaleDateString(undefined, {
			year: "numeric",
			month: "short",
			day: "numeric",
		});
	}

	function createCardElement(item, itemIndex = null) {
		const card = document.createElement("li");
		card.className = "star-card";
		const isPinnedUser =
			state.userMode === "pin" && state.userValue === item.login;
		if (isPinnedUser) {
			card.classList.add("star-card--pinned");
		}

		if (itemIndex !== null) {
			card.dataset.itemIndex = String(itemIndex);
		}

		const link = document.createElement("a");
		link.className = "repo-link";
		link.href = item.repo_html_url;
		link.textContent = item.repo_full_name;
		link.target = "_blank";
		link.rel = "noopener noreferrer";
		card.appendChild(link);

		if (item.repo_description) {
			const desc = document.createElement("p");
			desc.className = "star-description";
			desc.textContent = item.repo_description;
			desc.title = item.repo_description;
			card.appendChild(desc);
		}

		const meta = document.createElement("div");
		meta.className = "star-card__meta";

		const userButton = document.createElement("button");
		userButton.type = "button";
		userButton.className = "star-user-button";
		userButton.textContent = item.login;
		userButton.dataset.login = item.login;
		const match = state.userValue === item.login;
		if (match && state.userMode === "pin") {
			userButton.classList.add("is-pinned");
			userButton.setAttribute("aria-pressed", "true");
		} else if (match && state.userMode === "exclude") {
			userButton.classList.add("is-excluded");
			userButton.setAttribute("aria-pressed", "true");
			card.classList.add("star-card--excluded");
		} else {
			userButton.setAttribute("aria-pressed", "false");
		}
		userButton.title = "Click to cycle user filter";
		userButton.addEventListener("click", () => handleUserToggle(item.login));
		meta.appendChild(userButton);

		const starredTime = document.createElement("time");
		starredTime.dateTime = item.starred_at;
		starredTime.textContent = formatRelativeTime(item.starred_at_ms);
		starredTime.title = `Starred ${new Date(item.starred_at).toLocaleString()}`;
		starredTime.className = "timestamp-value";
		meta.appendChild(starredTime);

		if (item.repo_language) {
			const lang = document.createElement("span");
			lang.className = "meta-lang";
			lang.textContent = item.repo_language;
			meta.appendChild(lang);
		}

		if (item.repo_topics.length > 0) {
			const topicsWrap = document.createElement("span");
			topicsWrap.className = "topics";
			const limited = item.repo_topics.slice(0, 5);
			for (const topic of limited) {
				const span = document.createElement("span");
				span.className = "topic-tag";
				span.textContent = topic;
				topicsWrap.appendChild(span);
			}
			meta.appendChild(topicsWrap);
		}

		card.appendChild(meta);
		return card;
	}

	function createEmptyStateItem() {
		const empty = document.createElement("li");
		empty.className = "empty-state";
		empty.textContent = "No matches found for the current filters.";
		return empty;
	}

	function shouldVirtualizeList(items) {
		const totalAvailable =
			state.pageMeta && typeof state.pageMeta.total === "number"
				? state.pageMeta.total
				: items.length;
		return (
			(totalAvailable > VIRTUALIZE_LENGTH_THRESHOLD || state.pageSize > 50) &&
			items.length > VIRTUAL_WINDOW
		);
	}

	function enableVirtualScroll(items) {
		virtualState.enabled = true;
		virtualState.items = items;
		virtualState.startIndex = 0;
		virtualState.endIndex = Math.min(items.length, VIRTUAL_WINDOW);
		updateVirtualOffsets();
		attachVirtualListeners();
		drawVirtualSlice(true);
	}

	function disableVirtualScroll() {
		if (!virtualState.enabled) {
			return;
		}
		virtualState.enabled = false;
		virtualState.items = [];
		virtualState.startIndex = 0;
		virtualState.endIndex = 0;
		detachVirtualListeners();
		if (dom.virtualStatus) {
			dom.virtualStatus.hidden = true;
		}
	}

	function attachVirtualListeners() {
		if (virtualState.listenersAttached) {
			return;
		}
		window.addEventListener("scroll", handleVirtualScroll, { passive: true });
		window.addEventListener("resize", handleVirtualResize);
		virtualState.listenersAttached = true;
	}

	function detachVirtualListeners() {
		if (!virtualState.listenersAttached) {
			return;
		}
		window.removeEventListener("scroll", handleVirtualScroll);
		window.removeEventListener("resize", handleVirtualResize);
		virtualState.listenersAttached = false;
	}

	function handleVirtualScroll() {
		if (!virtualState.enabled) {
			return;
		}
		updateVirtualWindow(false);
	}

	function handleVirtualResize() {
		if (!virtualState.enabled) {
			return;
		}
		updateVirtualOffsets();
		updateVirtualWindow(true);
	}

	function updateVirtualOffsets() {
		const listRect = dom.list.getBoundingClientRect();
		virtualState.listOffset = listRect.top + window.scrollY;
	}

	function updateVirtualWindow(force) {
		if (!virtualState.enabled || virtualState.items.length === 0) {
			return;
		}
		const scrollOffset = Math.max(0, window.scrollY - virtualState.listOffset);
		const estimatedIndex = Math.floor(
			scrollOffset / Math.max(virtualState.itemHeight, 1),
		);
		let nextStart = Math.max(0, estimatedIndex - VIRTUAL_OVERSCAN);
		let nextEnd = Math.min(
			virtualState.items.length,
			nextStart + VIRTUAL_WINDOW,
		);
		const focusedIndex = getFocusedVirtualIndex();
		if (focusedIndex !== null) {
			if (focusedIndex < nextStart) {
				nextStart = Math.max(0, focusedIndex - VIRTUAL_OVERSCAN);
			} else if (focusedIndex >= nextEnd) {
				nextStart = Math.max(0, focusedIndex - Math.floor(VIRTUAL_WINDOW / 2));
			}
			nextEnd = Math.min(virtualState.items.length, nextStart + VIRTUAL_WINDOW);
		}
		if (
			!force &&
			nextStart === virtualState.startIndex &&
			nextEnd === virtualState.endIndex
		) {
			return;
		}
		virtualState.startIndex = nextStart;
		virtualState.endIndex = nextEnd;
		drawVirtualSlice();
	}

	function drawVirtualSlice(forceEmptyCheck) {
		const list = dom.list;
		list.replaceChildren();
		if (virtualState.items.length === 0) {
			list.appendChild(createEmptyStateItem());
			return;
		}
		showVirtualStatus("Loading more stars…");
		const beforeSpacer = document.createElement("li");
		beforeSpacer.className = "virtual-spacer";
		beforeSpacer.style.height = `${virtualState.startIndex * virtualState.itemHeight}px`;
		beforeSpacer.setAttribute("aria-hidden", "true");
		list.appendChild(beforeSpacer);

		const slice = virtualState.items.slice(
			virtualState.startIndex,
			virtualState.endIndex,
		);
		if (slice.length === 0 && forceEmptyCheck) {
			list.appendChild(createEmptyStateItem());
		}
		slice.forEach((item, idx) => {
			list.appendChild(createCardElement(item, virtualState.startIndex + idx));
		});
		if (slice.length > 0) {
			noteFirstListPaint("virtual");
		}

		const afterSpacer = document.createElement("li");
		afterSpacer.className = "virtual-spacer";
		const remaining = Math.max(
			0,
			virtualState.items.length - virtualState.endIndex,
		);
		afterSpacer.style.height = `${remaining * virtualState.itemHeight}px`;
		afterSpacer.setAttribute("aria-hidden", "true");
		list.appendChild(afterSpacer);

		measureVirtualItemHeight();
	}

	function measureVirtualItemHeight() {
		const cards = dom.list.querySelectorAll(".star-card");
		if (!cards || cards.length === 0) {
			return;
		}
		const totalHeight = Array.from(cards).reduce(
			(acc, card) => acc + card.getBoundingClientRect().height,
			0,
		);
		const average = totalHeight / cards.length;
		if (
			Number.isFinite(average) &&
			average > 0 &&
			Math.abs(average - virtualState.itemHeight) > 5
		) {
			virtualState.itemHeight = average;
			updateVirtualWindow(true);
		}
	}

	function showVirtualStatus(message, duration = 500) {
		if (!dom.virtualStatus) {
			return;
		}
		dom.virtualStatus.textContent = message;
		dom.virtualStatus.hidden = false;
		if (virtualState.statusTimer) {
			window.clearTimeout(virtualState.statusTimer);
		}
		virtualState.statusTimer = window.setTimeout(() => {
			dom.virtualStatus.hidden = true;
		}, duration);
	}

	function getFocusedVirtualIndex() {
		const active = document.activeElement;
		if (!active || !dom.list) {
			return null;
		}
		if (!dom.list.contains(active)) {
			return null;
		}
		const card = active.closest?.(".star-card");
		if (!card) {
			return null;
		}
		const value = card.getAttribute("data-item-index");
		if (value === null) {
			return null;
		}
		const parsed = Number.parseInt(value, 10);
		return Number.isFinite(parsed) ? parsed : null;
	}

	function applyFilters() {
		const visible = state.items.slice();
		visible.sort((a, b) => b.fetched_at_ms - a.fetched_at_ms);

		renderList(visible);
		renderPagination();
		renderUserBanner();
		renderQuickFilters();
	}

	function handleUserToggle(login) {
		if (state.userValue !== login) {
			state.userMode = "pin";
			state.userValue = login;
		} else if (state.userMode === "pin") {
			state.userMode = "exclude";
		} else {
			state.userMode = "none";
			state.userValue = null;
		}
		requestFilterUpdate();
	}

	function normalizeItems(rawItems) {
		let newest = 0;
		const normalized = rawItems.map((item) => {
			const normalizedTier = item.user_activity_tier
				? item.user_activity_tier.toLowerCase()
				: null;
			const topics = Array.isArray(item.repo_topics) ? item.repo_topics : [];
			const starredMs = Date.parse(item.starred_at) || 0;
			const fetchedMs = Date.parse(item.fetched_at) || 0;
			if (fetchedMs > newest) {
				newest = fetchedMs;
			}
			return {
				...item,
				normalizedTier,
				repo_topics: topics,
				starred_at_ms: starredMs,
				fetched_at_ms: fetchedMs,
			};
		});
		return { items: normalized, newestFetched: newest };
	}

	function applyPageData(normalizedItems, meta, options = {}) {
		state.items = normalizedItems;
		state.pageMeta = meta || null;
		const nextPage = meta?.page ?? state.page;
		const pageChanged = state.page !== nextPage;
		state.page = nextPage;
		state.renderSource = options.source || "network";
		state.firstListPaintRecorded = false;
		populateFilters();
		computeQuickFilters();
		applyFilters();
		const shouldPersist =
			options.shouldPersist ?? options.manual ?? pageChanged;
		if (shouldPersist) {
			persistUiState();
			syncUrl();
		}
	}

	async function loadPage(page, options = {}) {
		const targetPage = Math.max(1, page || 1);
		const manual = Boolean(options.manual);
		const initial = Boolean(options.initial);
		const bypassCache = Boolean(options.bypassCache);
		resetPaginationCachesIfNeeded();
		const loadMarker = `loadPage:p${targetPage}`;
		markPerf(loadMarker);
		logPerf("loadPage", { page: targetPage, manual, initial, bypassCache });
		if (!bypassCache) {
			const cached = getCachedPageEntry(targetPage);
			if (cached) {
				logPerf("cache hit", { page: targetPage });
				const normalized = normalizeItems(cached.rawItems);
				applyPageData(normalized.items, cached.meta, {
					manual,
					source: "cache",
				});
				return;
			}
		}
		await fetchStars({ manual, initial, pageOverride: targetPage });
	}

	async function fetchStars(options = {}) {
		if (isFetching) {
			return;
		}
		const manual = Boolean(options.manual);
		const initial = Boolean(options.initial);
		const targetPage = Math.max(1, options.pageOverride ?? state.page ?? 1);
		const ignoreEtag = Boolean(options.ignoreEtag);
		const fetchMarker = `fetch:stars:p${targetPage}`;
		markPerf(`${fetchMarker}:start`);
		logPerf("fetch start", { page: targetPage, manual, initial, ignoreEtag });
		isFetching = true;
		dom.retryButton.disabled = true;

		if (initial) {
			setStatus("Loading…");
		} else if (manual) {
			setStatus("Refreshing…");
		} else {
			setStatus("Refreshing…");
		}

		clearError();

		try {
			const headers = {};
			const etagKey = `${currentFilterSignature}|${targetPage}`;
			if (!ignoreEtag && etagCache.has(etagKey)) {
				headers["If-None-Match"] = etagCache.get(etagKey);
			}
			const queryString = buildApiQuery({ page: targetPage }).toString();
			const response = await fetchImpl(
				withBasePath(`/api/stars${queryString ? `?${queryString}` : ""}`),
				{ headers },
			);
			const responseEtag = response.headers.get("ETag");
			if (responseEtag) {
				etagCache.set(etagKey, responseEtag);
			}
			if (response.status === 304) {
				const cached = getCachedPageEntry(targetPage);
				if (cached) {
					const normalized = normalizeItems(cached.rawItems);
					applyPageData(normalized.items, cached.meta, {
						manual,
						source: "cache",
					});
					markPerf(`${fetchMarker}:304-cache`);
					measurePerf(
						`${fetchMarker}:duration`,
						`${fetchMarker}:start`,
						`${fetchMarker}:304-cache`,
					);
					clearPerfMeasures(`${fetchMarker}:duration`);
					logPerf("fetch reused cache", { page: targetPage });
					lastSyncedAt = new Date();
					backoffMs = REFRESH_INTERVAL_MS;
					setStatus("");
					scheduleNextFetch(REFRESH_INTERVAL_MS);
					return;
				}
				etagCache.delete(etagKey);
				isFetching = false;
				await fetchStars({
					manual,
					initial,
					pageOverride: targetPage,
					ignoreEtag: true,
				});
				return;
			}
			if (!response.ok) {
				throw new Error(`Request failed with status ${response.status}`);
			}
			const payload = await response.json();
			const rawItems = Array.isArray(payload)
				? payload
				: Array.isArray(payload?.items)
					? payload.items
					: [];
			const meta = payload?.meta ?? null;
			storePageCacheEntry(meta?.page ?? targetPage, rawItems, meta);
			const normalized = normalizeItems(rawItems);
			markPerf(`${fetchMarker}:done`);
			measurePerf(
				`${fetchMarker}:duration`,
				`${fetchMarker}:start`,
				`${fetchMarker}:done`,
			);
			clearPerfMeasures(`${fetchMarker}:duration`);
			applyPageData(normalized.items, meta, {
				manual,
				source: options.source || "network",
			});
			logPerf("fetch success", {
				page: targetPage,
				count: normalized.items.length,
			});
			lastSyncedAt = new Date();
			backoffMs = REFRESH_INTERVAL_MS;
			setStatus("");
			scheduleNextFetch(REFRESH_INTERVAL_MS);
		} catch (err) {
			console.error(err);
			logPerf("fetch failure", { page: targetPage, message: err?.message });
			showError("Failed to refresh starred repositories. Refresh when ready.");
			backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
			const seconds = Math.max(Math.round(backoffMs / 1000), 1);
			setStatus(`Retrying in ${seconds}s…`);
			scheduleNextFetch(backoffMs);
		} finally {
			isFetching = false;
			dom.retryButton.disabled = false;
			renderPagination();
		}
	}

	async function fetchFilterOptions() {
		try {
			const headers = {};
			if (optionsEtag) {
				headers["If-None-Match"] = optionsEtag;
			}
			const response = await fetchImpl(withBasePath("/api/options"), {
				headers,
			});
			if (response.status === 304) {
				return;
			}
			if (!response.ok) {
				throw new Error(
					`Options request failed with status ${response.status}`,
				);
			}
			const payload = await response.json();
			state.filterOptions.languages = Array.isArray(payload?.languages)
				? payload.languages
				: [];
			state.filterOptions.activity = Array.isArray(payload?.activity_tiers)
				? payload.activity_tiers
				: [];
			optionsEtag = response.headers.get("ETag") || optionsEtag;
			populateFilters();
			computeQuickFilters();
		} catch (err) {
			console.warn("Failed to fetch filter options", err);
		}
	}

	function initControls() {
		dom.searchInput.value = state.search;

		dom.searchInput.addEventListener("input", (event) => {
			state.search = event.target.value;
			if (searchDebounce) {
				window.clearTimeout(searchDebounce);
			}
			searchDebounce = window.setTimeout(() => {
				requestFilterUpdate();
			}, 250);
		});

		dom.languageFilter.addEventListener("change", (event) => {
			state.language = event.target.value || "all";
			requestFilterUpdate();
		});

		dom.activityFilter.addEventListener("change", (event) => {
			state.activity = event.target.value || "all";
			requestFilterUpdate();
		});

		dom.pagePrev.addEventListener("click", () => {
			if (state.pageMeta?.has_prev) {
				loadPage(Math.max(1, state.page - 1), { manual: true });
			}
		});

		dom.pageNext.addEventListener("click", () => {
			if (state.pageMeta?.has_next) {
				loadPage(state.page + 1, { manual: true });
			}
		});

		dom.retryButton.addEventListener("click", () => {
			backoffMs = REFRESH_INTERVAL_MS;
			clearError();
			loadPage(state.page, { manual: true, bypassCache: true });
		});

		dom.userFilterClear.addEventListener("click", () => {
			state.userMode = "none";
			state.userValue = null;
			requestFilterUpdate();
		});

		document.addEventListener("visibilitychange", () => {
			if (!document.hidden) {
				const age = lastSyncedAt
					? Date.now() - lastSyncedAt.getTime()
					: Infinity;
				if (age > REFRESH_INTERVAL_MS) {
					backoffMs = REFRESH_INTERVAL_MS;
					loadPage(state.page, { manual: true, bypassCache: true });
				}
			}
		});

		window.addEventListener("beforeunload", () => {
			if (refreshTimer !== null) {
				window.clearTimeout(refreshTimer);
			}
		});
	}

	function requestFilterUpdate({ resetPage = true, manual = true } = {}) {
		if (searchDebounce) {
			window.clearTimeout(searchDebounce);
			searchDebounce = null;
		}
		if (resetPage) {
			state.page = 1;
		}
		resetPaginationCachesIfNeeded();
		persistUiState();
		syncUrl();
		loadPage(state.page, { manual, bypassCache: true });
	}

	function isEditableTarget(target) {
		if (!target) {
			return false;
		}
		const nodeName = target.nodeName.toLowerCase();
		if (
			nodeName === "input" ||
			nodeName === "textarea" ||
			target.isContentEditable
		) {
			return true;
		}
		return false;
	}

	function cycleLanguageFilter() {
		const options = Array.from(dom.languageFilter.options).map(
			(opt) => opt.value,
		);
		let idx = options.indexOf(state.language);
		if (idx === -1) {
			idx = 0;
		}
		idx = (idx + 1) % options.length;
		state.language = options[idx];
		dom.languageFilter.value = state.language;
		requestFilterUpdate();
	}

	function openShortcutModal() {
		if (!dom.shortcutModal) {
			return;
		}
		dom.shortcutModal.hidden = false;
		dom.shortcutModal.removeAttribute("aria-hidden");
		if (dom.shortcutClose) {
			dom.shortcutClose.focus();
		}
	}

	function closeShortcutModal() {
		if (!dom.shortcutModal || dom.shortcutModal.hidden) {
			return;
		}
		dom.shortcutModal.hidden = true;
		dom.shortcutModal.setAttribute("aria-hidden", "true");
	}

	function toggleShortcutModal() {
		if (!dom.shortcutModal) {
			return;
		}
		if (dom.shortcutModal.hidden) {
			openShortcutModal();
		} else {
			closeShortcutModal();
		}
	}

	function registerKeyboardShortcuts() {
		document.addEventListener("keydown", (event) => {
			if (event.defaultPrevented) {
				return;
			}
			const target = event.target;
			const key = event.key;

			if (key === "Escape") {
				if (dom.shortcutModal && !dom.shortcutModal.hidden) {
					closeShortcutModal();
					event.preventDefault();
				}
				return;
			}

			if (isEditableTarget(target) && !event.altKey) {
				return;
			}

			if (key === "/") {
				event.preventDefault();
				dom.searchInput.focus();
				dom.searchInput.select();
				return;
			}

			if (key === "?") {
				event.preventDefault();
				toggleShortcutModal();
				return;
			}

			if (key === "[") {
				event.preventDefault();
				dom.pagePrev.click();
				return;
			}

			if (key === "]") {
				event.preventDefault();
				dom.pageNext.click();
				return;
			}

			if (key === "l" || key === "L") {
				event.preventDefault();
				cycleLanguageFilter();
				return;
			}

			if (key === "r" || key === "R") {
				event.preventDefault();
				backoffMs = REFRESH_INTERVAL_MS;
				loadPage(state.page, { manual: true, bypassCache: true });
			}
		});

		if (dom.shortcutClose) {
			dom.shortcutClose.addEventListener("click", () => {
				closeShortcutModal();
			});
		}
		if (dom.shortcutModal) {
			dom.shortcutModal.addEventListener("click", (event) => {
				if (event.target === dom.shortcutModal) {
					closeShortcutModal();
				}
			});
		}
	}

	function registerTestHook() {
		if (window.__STARCHASER_TEST_HOOK__) {
			window.__STARCHASER_TEST_HOOK__({
				triggerRefresh: () =>
					loadPage(state.page, { manual: true, bypassCache: true }),
				overrideFetch: (fn) => {
					fetchImpl = fn;
				},
				state,
				getLastSyncedAt: () => lastSyncedAt,
			});
		}
	}

	function initialise() {
		applySnapshot(loadUiSnapshot());
		currentFilterSignature = computeFilterSignature();
		cacheSignature = currentFilterSignature;
		initControls();
		renderQuickFilters();
		renderUserBanner();

		registerTestHook();
		registerKeyboardShortcuts();
		fetchFilterOptions();
		loadPage(state.page, { initial: true, bypassCache: true });
	}

	initialise();
})();
