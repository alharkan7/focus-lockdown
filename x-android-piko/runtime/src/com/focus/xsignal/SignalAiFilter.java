package com.focus.xsignal;

import android.content.Context;
import android.os.Looper;
import android.util.Log;

import java.util.AbstractMap;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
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
        if (!SignalConfig.ENABLED || !SignalClassifierClient.hasAnyKey()) {
            return baseFiltered;
        }

        // Step 2: Home-feed-only gate (skip profiles, search results, threads, bookmarks, lists)
        String typeName = resolveTimelineTypeName(timelineType);
        if (SignalConfig.HOME_FEED_ONLY && !HOME_TIMELINE_TYPES.contains(typeName)) {
            return baseFiltered;
        }

        try {
            Context ctx = Utils.getContext();
            CACHE.ensureInitialized(ctx);

            List<Object> source = toList((Iterable<?>) baseFiltered);
            if (source.isEmpty()) return baseFiltered;

            // Step 3: Collect all uncached posts in this Home timeline emission
            LinkedHashMap<String, String> uncached = new LinkedHashMap<>();
            for (Object topItem : source) {
                collectUncachedFromTopLevel(topItem, uncached);
            }

            boolean onMain = Looper.myLooper() == Looper.getMainLooper();
            if (!uncached.isEmpty()) {
                classifyBatch(uncached, onMain);
            }

            // Step 4: Filter out rejected posts & clean modules in one pass
            List<Object> kept = new ArrayList<>(source.size());
            int keptCount = 0;
            int hiddenCount = 0;
            boolean changed = false;

            for (Object topItem : source) {
                Object evaluated = filterTopLevelItem(topItem);
                if (evaluated == REMOVED) {
                    changed = true;
                    hiddenCount++;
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
                        + " hidden=" + hiddenCount);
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
            maybeCollectPost(inner, out);
        } else if (NewXTimelineFilter.isTimelineModule(inner)) {
            List<?> children = NewXTimelineFilter.getModuleInnerContent(inner);
            if (children == null) return;
            for (Object child : children) {
                if (child == null) continue;
                Object childItem = NewXTimelineFilter.getModuleItem(child);
                if (childItem != null && NewXTimelineFilter.isTimelinePost(childItem)) {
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

    private static Object filterTopLevelItem(Object original) {
        if (original == null) return null;
        if (NewXTimelineFilter.isTimelineModuleItem(original)) {
            Object inner = NewXTimelineFilter.getModuleItem(original);
            Object res = filterCoreItem(inner);
            if (res == REMOVED) return REMOVED;
            if (res == inner) return original;
            return NewXTimelineFilter.copyModuleItem(
                    original,
                    res,
                    NewXTimelineFilter.isModuleItemDispensable(original)
            );
        }
        return filterCoreItem(original);
    }

    private static Object filterCoreItem(Object item) {
        if (item == null) return null;
        if (NewXTimelineFilter.isTimelinePost(item)) {
            return shouldHidePost(item) ? REMOVED : item;
        }
        if (NewXTimelineFilter.isTimelineModule(item)) {
            return filterModule(item);
        }
        return item;
    }

    private static Object filterModule(Object module) {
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
            if (inner != null && NewXTimelineFilter.isTimelinePost(inner) && shouldHidePost(inner)) {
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

        Object displayType = NewXTimelineFilter.getModuleDisplayType(module);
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
