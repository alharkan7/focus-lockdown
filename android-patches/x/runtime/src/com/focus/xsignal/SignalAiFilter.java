package com.focus.xsignal;

import android.content.Context;
import android.os.Looper;
import android.util.Log;

import java.lang.reflect.Field;
import java.util.AbstractMap;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;

import app.morphe.extension.newx.timeline.NewXTimelineFilter;
import app.morphe.extension.shared.Utils;

/**
 * Injected into NewXTimelineSuccess.<init>(timelineType, timelineItems, ...).
 *
 * 1. Always runs Piko's built-in NewXTimelineFilter (ads, who-to-follow, discover more, keywords).
 * 2. Only when timelineType is a Home feed (FOR_YOU, FOLLOWING, RANKED_FOLLOWING, HOME_SUBSCRIBED),
 *    classifies uncached posts in parallel via Jev/OpenRouter/Gemini + SQLite cache and drops
 *    non-preferred posts cleanly before NewX renders them.
 */
public final class SignalAiFilter {
    private static final String TAG = "XSignalFilter";
    private static final int MAX_WORKERS = 6;
    private static final long BG_BATCH_BUDGET_MS = 5500L;
    private static final long MAIN_THREAD_BUDGET_MS = 450L;
    private static final int MAX_TEXT_CHARS = 650;

    private static final Set<String> HOME_TIMELINE_TYPES = new HashSet<>();
    static {
        HOME_TIMELINE_TYPES.add("FOR_YOU");
        HOME_TIMELINE_TYPES.add("FOLLOWING");
        HOME_TIMELINE_TYPES.add("RANKED_FOLLOWING");
        HOME_TIMELINE_TYPES.add("HOME_SUBSCRIBED");
    }

    private static final SignalVerdictCache CACHE = new SignalVerdictCache();
    private static final Set<String> INFLIGHT = Collections.newSetFromMap(new ConcurrentHashMap<String, Boolean>());
    private static final Set<String> LOGGED_MODULES = Collections.newSetFromMap(new ConcurrentHashMap<String, Boolean>());
    private static volatile boolean postDisplayTypeResolved = false;
    private static volatile Field postDisplayTypeField = null;
    private static final ExecutorService POOL = Executors.newFixedThreadPool(MAX_WORKERS, new ThreadFactory() {
        private int count = 0;

        @Override
        public Thread newThread(Runnable r) {
            Thread t = new Thread(r, "x-signal-worker-" + (++count));
            t.setDaemon(true);
            return t;
        }
    });

    private SignalAiFilter() {
    }

    public static Object filterTimeline(Object timelineType, Object timelineItems) {
        // Step 1: Always run Piko's own timeline filter (ads, who-to-follow, discover more, etc.)
        Object baseFiltered = NewXTimelineFilter.filterTimelineItems(timelineItems);
        if (baseFiltered == null || !(baseFiltered instanceof Iterable<?>)) {
            return baseFiltered;
        }
        if (!SignalConfig.ENABLED) {
            return baseFiltered;
        }

        // Step 2: Home-feed-only gate (skip profiles, search results, threads, bookmarks, lists)
        String typeName = resolveTimelineTypeName(timelineType);
        if (SignalConfig.HOME_FEED_ONLY && !HOME_TIMELINE_TYPES.contains(typeName)) {
            return baseFiltered;
        }

        try {
            boolean aiEnabled = SignalClassifierClient.hasAnyKey();
            if (aiEnabled) {
                Context ctx = Utils.getContext();
                CACHE.ensureInitialized(ctx);
            }

            List<Object> source = toList((Iterable<?>) baseFiltered);
            if (source.isEmpty()) return baseFiltered;

            // Step 3: Collect all uncached posts in this Home timeline emission
            // (skipping distracting video carousel / "Videos for you" modules so we don't waste API calls on them)
            LinkedHashMap<String, String> uncached = new LinkedHashMap<>();
            if (aiEnabled) {
                for (Object topItem : source) {
                    collectUncachedFromTopLevel(topItem, uncached);
                }
            }

            boolean onMain = Looper.myLooper() == Looper.getMainLooper();
            if (!uncached.isEmpty()) {
                classifyBatch(uncached, onMain);
            }

            // Step 4: Filter out distracting modules + AI-rejected posts in one pass
            List<Object> kept = new ArrayList<>(source.size());
            int keptCount = 0;
            int hiddenCount = 0;
            int droppedModules = 0;
            boolean changed = false;

            for (Object topItem : source) {
                int[] moduleDropFlag = new int[1];
                Object evaluated = filterTopLevelItem(topItem, typeName, aiEnabled, moduleDropFlag);
                if (evaluated == REMOVED) {
                    changed = true;
                    hiddenCount++;
                    droppedModules += moduleDropFlag[0];
                } else {
                    if (evaluated != topItem) changed = true;
                    kept.add(evaluated);
                    keptCount++;
                }
            }

            if (hiddenCount > 0 || !uncached.isEmpty()) {
                Log.i(TAG, "type=" + typeName
                        + " main=" + onMain
                        + " total=" + source.size()
                        + " newApi=" + uncached.size()
                        + " kept=" + keptCount
                        + " hidden=" + hiddenCount
                        + (droppedModules > 0 ? (" droppedModules=" + droppedModules) : ""));
            }

            if (!changed) return baseFiltered;
            return NewXTimelineFilter.immutableList(kept);
        } catch (Throwable t) {
            Log.e(TAG, "SignalAiFilter error on type=" + typeName + ": " + t.getMessage(), t);
            return baseFiltered;
        }
    }

    private static final Object REMOVED = new Object();

    private static String resolveTimelineTypeName(Object timelineType) {
        if (timelineType == null) return "NULL";
        if (timelineType instanceof Enum<?>) {
            return ((Enum<?>) timelineType).name();
        }
        return String.valueOf(timelineType);
    }

    private static List<Object> toList(Iterable<?> iterable) {
        if (iterable instanceof List<?>) {
            @SuppressWarnings("unchecked")
            List<Object> list = (List<Object>) iterable;
            return list;
        }
        List<Object> out = new ArrayList<>();
        for (Object item : iterable) out.add(item);
        return out;
    }

    private static void collectUncachedFromTopLevel(Object item, Map<String, String> out) {
        if (item == null) return;
        Object inner = NewXTimelineFilter.isTimelineModuleItem(item)
                ? NewXTimelineFilter.getModuleItem(item)
                : item;
        if (inner == null) return;

        if (NewXTimelineFilter.isTimelinePost(inner)) {
            if (!isMediaShortPost(inner)) {
                maybeCollectPost(inner, out);
            }
        } else if (NewXTimelineFilter.isTimelineModule(inner)) {
            if (getModuleDropReason(inner) != null) {
                return;
            }
            List<?> children = NewXTimelineFilter.getModuleInnerContent(inner);
            if (children == null) return;
            for (Object child : children) {
                if (child == null) continue;
                Object childItem = NewXTimelineFilter.getModuleItem(child);
                if (childItem != null && NewXTimelineFilter.isTimelinePost(childItem) && !isMediaShortPost(childItem)) {
                    maybeCollectPost(childItem, out);
                }
            }
        }
    }

    private static void maybeCollectPost(Object post, Map<String, String> out) {
        String id = extractPostKey(post);
        if (id == null || CACHE.get(id) != null || out.containsKey(id)) return;
        String text = extractPostPromptText(post);
        if (text == null) return;
        out.put(id, text);
    }

    private static void classifyBatch(Map<String, String> uncached, boolean onMainThread) {
        final long budgetMs = onMainThread ? MAIN_THREAD_BUDGET_MS : BG_BATCH_BUDGET_MS;
        final long deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(budgetMs);

        List<Map.Entry<String, Future<SignalClassifierClient.Verdict>>> futures = new ArrayList<>(uncached.size());
        for (final Map.Entry<String, String> entry : uncached.entrySet()) {
            final String id = entry.getKey();
            final String text = entry.getValue();
            if (!INFLIGHT.add(id)) continue;

            Future<SignalClassifierClient.Verdict> f = POOL.submit(() -> {
                try {
                    SignalClassifierClient.Verdict v = SignalClassifierClient.classify(id, text);
                    if (v.persistable) {
                        Map<String, SignalClassifierClient.Verdict> single = new HashMap<>(2);
                        single.put(id, v);
                        CACHE.putBatch(single);
                    }
                    return v;
                } finally {
                    INFLIGHT.remove(id);
                }
            });
            futures.add(new AbstractMap.SimpleImmutableEntry<>(id, f));
        }

        for (Map.Entry<String, Future<SignalClassifierClient.Verdict>> pair : futures) {
            long remainingMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime());
            if (remainingMs <= 0) {
                // Leave still-running workers running in background so they populate SQLite cache for next pass
                break;
            }
            try {
                pair.getValue().get(remainingMs, TimeUnit.MILLISECONDS);
            } catch (Throwable ignored) {
                // Timed out or interrupted — worker still finishes asynchronously
            }
        }
    }

    private static Object filterTopLevelItem(Object original, String typeName, boolean aiEnabled, int[] moduleDropFlag) {
        if (original == null) return null;
        if (NewXTimelineFilter.isTimelineModuleItem(original)) {
            Object inner = NewXTimelineFilter.getModuleItem(original);
            Object res = filterCoreItem(inner, typeName, aiEnabled, moduleDropFlag);
            if (res == REMOVED) return REMOVED;
            if (res == inner) return original;
            return NewXTimelineFilter.copyModuleItem(
                    original,
                    res,
                    NewXTimelineFilter.isModuleItemDispensable(original)
            );
        }
        return filterCoreItem(original, typeName, aiEnabled, moduleDropFlag);
    }

    private static Object filterCoreItem(Object item, String typeName, boolean aiEnabled, int[] moduleDropFlag) {
        if (item == null) return null;
        if (NewXTimelineFilter.isTimelinePost(item)) {
            if (isMediaShortPost(item)) return REMOVED;
            return (aiEnabled && shouldHidePost(item)) ? REMOVED : item;
        }
        if (NewXTimelineFilter.isTimelineModule(item)) {
            return filterModule(item, typeName, aiEnabled, moduleDropFlag);
        }
        return item;
    }

    private static Object filterModule(Object module, String typeName, boolean aiEnabled, int[] moduleDropFlag) {
        String dropReason = getModuleDropReason(module);
        if (dropReason != null) {
            moduleDropFlag[0] = 1;
            logModuleOnce("drop", dropReason, typeName, module);
            return REMOVED;
        }

        Object displayTypeObj = NewXTimelineFilter.getModuleDisplayType(module);
        String displayStr = displayTypeObj != null ? displayTypeObj.toString() : "";
        if (!displayStr.startsWith("VerticalConversation")
                && !"VerticalWithContextLine".equals(displayStr)
                && !"ConversationTree".equals(displayStr)) {
            logModuleOnce("keep", "kept", typeName, module);
        }

        if (!aiEnabled) return module;

        List<?> children = NewXTimelineFilter.getModuleInnerContent(module);
        if (children == null || children.isEmpty()) return module;

        List<Object> keptChildren = null;
        Set<Object> removedPostIds = null;
        boolean changed = false;

        for (int i = 0; i < children.size(); i++) {
            Object child = children.get(i);
            if (child == null) {
                if (keptChildren != null) keptChildren.add(null);
                continue;
            }
            Object inner = NewXTimelineFilter.getModuleItem(child);
            if (inner != null && NewXTimelineFilter.isTimelinePost(inner)
                    && (isMediaShortPost(inner) || shouldHidePost(inner))) {
                if (keptChildren == null) {
                    keptChildren = new ArrayList<>(children.size());
                    keptChildren.addAll(children.subList(0, i));
                }
                changed = true;
                Object rawPostId = NewXTimelineFilter.getPostId(inner);
                if (rawPostId != null) {
                    if (removedPostIds == null) removedPostIds = new HashSet<>();
                    removedPostIds.add(rawPostId);
                }
                continue;
            }
            if (keptChildren != null) keptChildren.add(child);
        }

        if (!changed) return module;
        if (keptChildren == null || keptChildren.isEmpty()) return REMOVED;

        Object displayType = displayTypeObj;
        if (removedPostIds != null && !removedPostIds.isEmpty() && NewXTimelineFilter.isVerticalConversation(displayType)) {
            List<?> origIds = NewXTimelineFilter.getVerticalConversationPostIds(displayType);
            if (origIds != null && !origIds.isEmpty()) {
                List<Object> filteredIds = new ArrayList<>(origIds.size());
                for (Object id : origIds) {
                    if (!removedPostIds.contains(id)) filteredIds.add(id);
                }
                if (filteredIds.size() != origIds.size()) {
                    displayType = NewXTimelineFilter.copyVerticalConversation(displayType, filteredIds);
                }
            }
        }

        return NewXTimelineFilter.copyModule(
                module,
                keptChildren,
                NewXTimelineFilter.getModuleHeader(module),
                NewXTimelineFilter.getModuleFooter(module),
                displayType,
                NewXTimelineFilter.getModuleSortIndex(module),
                NewXTimelineFilter.getModuleEntryId(module),
                NewXTimelineFilter.getModuleClientEventInfo(module)
        );
    }

    /**
     * Detects bait video recommendation sections on Home feeds ("Videos for you" horizontal/vertical grids,
     * CompactCarousel / MediaShort video carousels, and immersive video modules).
     */
    private static String getModuleDropReason(Object module) {
        if (module == null) return null;

        Object displayType = NewXTimelineFilter.getModuleDisplayType(module);
        String displayStr = displayType != null ? displayType.toString() : "";

        // 1. Check children for PostDisplayType.MediaShort (NewX's native video carousel tile type)
        List<?> children = NewXTimelineFilter.getModuleInnerContent(module);
        if (children != null) {
            for (Object child : children) {
                if (child == null) continue;
                Object childItem = NewXTimelineFilter.getModuleItem(child);
                if (childItem != null && NewXTimelineFilter.isTimelinePost(childItem) && isMediaShortPost(childItem)) {
                    return "media_short_module";
                }
            }
        }

        // 2. Check module header text ("Videos for you", localized variants, etc.)
        String headerText = extractModuleHeaderText(NewXTimelineFilter.getModuleHeader(module));
        if (!headerText.isEmpty()) {
            String h = headerText.toLowerCase(Locale.ROOT);
            if (h.contains("videos for you")
                    || h.contains("video for you")
                    || h.contains("recommended videos")
                    || h.contains("trending videos")
                    || h.contains("popular videos")
                    || h.contains("short videos")
                    || h.contains("video untuk anda")
                    || h.contains("video untukmu")) {
                return "video_header";
            }
        }

        // 3. Check module entryId & clientEventInfo metadata
        String entryId = NewXTimelineFilter.getModuleEntryId(module);
        String entryLow = entryId != null ? entryId.toLowerCase(Locale.ROOT) : "";
        Object clientEvent = NewXTimelineFilter.getModuleClientEventInfo(module);
        String clientLow = clientEvent != null ? clientEvent.toString().toLowerCase(Locale.ROOT) : "";
        if (containsVideoCarouselMarker(entryLow) || containsVideoCarouselMarker(clientLow)) {
            return "video_meta";
        }

        // 4. On Home timelines, CompactCarousel & VerticalGrid are horizontal/grid recommendation strips
        //    (normal tweets and threads use top-level Post or Vertical/VerticalConversation/ConversationTree)
        if ("CompactCarousel".equals(displayStr)) {
            return "compact_carousel";
        }
        if ("VerticalGrid".equals(displayStr)) {
            return "vertical_grid";
        }

        return null;
    }

    private static boolean containsVideoCarouselMarker(String s) {
        if (s == null || s.isEmpty()) return false;
        return s.contains("video_carousel")
                || s.contains("video-carousel")
                || s.contains("videocarousel")
                || s.contains("videos_for_you")
                || s.contains("videos-for-you")
                || s.contains("immersive_video")
                || s.contains("immersive-video")
                || s.contains("mediashort")
                || s.contains("media_short")
                || s.contains("media-short")
                || s.contains("video_grid")
                || s.contains("video-grid")
                || s.contains("explore_video")
                || s.contains("explore-video");
    }

    private static String extractModuleHeaderText(Object header) {
        if (header == null) return "";
        String s = header.toString();
        if (s == null) return "";
        // ModuleHeader(text=Videos for you, isSticky=false, ...)
        int start = s.indexOf("text=");
        if (start < 0) return s;
        start += 5;
        int end = s.indexOf(", isSticky=", start);
        if (end < 0) end = s.indexOf(", ", start);
        if (end < 0) end = s.length();
        return s.substring(start, end).trim();
    }

    private static boolean isMediaShortPost(Object post) {
        if (post == null) return false;
        Field f = resolvePostDisplayTypeField(post);
        if (f == null) return false;
        try {
            Object val = f.get(post);
            return val instanceof Enum<?> && "MediaShort".equals(((Enum<?>) val).name());
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static Field resolvePostDisplayTypeField(Object post) {
        if (postDisplayTypeResolved) return postDisplayTypeField;
        synchronized (SignalAiFilter.class) {
            if (postDisplayTypeResolved) return postDisplayTypeField;
            try {
                for (Field f : post.getClass().getDeclaredFields()) {
                    Class<?> ft = f.getType();
                    if (!ft.isEnum()) continue;
                    Object[] constants = ft.getEnumConstants();
                    if (constants == null) continue;
                    for (Object c : constants) {
                        if (c instanceof Enum<?> && "MediaShort".equals(((Enum<?>) c).name())) {
                            f.setAccessible(true);
                            postDisplayTypeField = f;
                            postDisplayTypeResolved = true;
                            return f;
                        }
                    }
                }
            } catch (Throwable ignored) {
            }
            postDisplayTypeResolved = true;
            return null;
        }
    }

    private static void logModuleOnce(String action, String reason, String typeName, Object module) {
        try {
            String entryId = NewXTimelineFilter.getModuleEntryId(module);
            String key = action + ":" + (entryId != null ? entryId : System.identityHashCode(module));
            if (LOGGED_MODULES.size() > 500) {
                LOGGED_MODULES.clear();
            }
            if (!LOGGED_MODULES.add(key)) return;
            Object displayType = NewXTimelineFilter.getModuleDisplayType(module);
            String headerText = extractModuleHeaderText(NewXTimelineFilter.getModuleHeader(module));
            List<?> children = NewXTimelineFilter.getModuleInnerContent(module);
            int childCount = children != null ? children.size() : 0;
            Log.i(TAG, "Module " + action + " [" + reason + "] type=" + typeName
                    + " display=" + displayType
                    + " children=" + childCount
                    + " header=\"" + headerText + "\""
                    + " entryId=" + entryId);
        } catch (Throwable ignored) {
        }
    }

    private static boolean shouldHidePost(Object post) {
        String id = extractPostKey(post);
        if (id == null) return false;
        SignalVerdictCache.CachedVerdict cached = CACHE.get(id);
        return cached != null && !cached.allow;
    }

    private static String extractPostKey(Object post) {
        Object postId = NewXTimelineFilter.getPostId(post);
        if (postId != null) {
            String s = postId.toString().trim();
            if (!s.isEmpty()) return "x:" + s;
        }
        String entryId = NewXTimelineFilter.getPostEntryId(post);
        if (entryId != null && !entryId.trim().isEmpty()) {
            return "x:" + entryId.trim();
        }
        return null;
    }

    private static String extractPostPromptText(Object post) {
        String text = NewXTimelineFilter.getPostText(post);
        String cleanText = text != null ? text.replaceAll("\\s+", " ").trim() : "";
        if (cleanText.length() < 4) {
            return null;
        }
        String author = NewXTimelineFilter.getPostAuthorScreenName(post);
        String combined = (author != null && !author.trim().isEmpty())
                ? ("@" + author.trim() + ": " + cleanText)
                : cleanText;
        return combined.length() > MAX_TEXT_CHARS
                ? combined.substring(0, MAX_TEXT_CHARS)
                : combined;
    }
}
