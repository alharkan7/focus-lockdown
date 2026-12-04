package com.focus.lisignal;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import com.linkedin.android.infra.sdui.viewmodel.SduiPagedList;
import com.linkedin.android.litrackingcompose.ui.ViewNameHierarchyNode;
import com.linkedin.sdui.ScreenContext;
import com.linkedin.sdui.TransformContext;
import com.linkedin.sdui.viewdata.ComponentProperties;
import com.linkedin.sdui.viewdata.SduiComponentViewData;
import com.linkedin.sdui.viewdata.accessibility.ComponentVisitor;
import com.linkedin.sdui.viewdata.text.TextModelViewData;

import java.lang.reflect.Field;
import java.lang.reflect.Modifier;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import kotlin.jvm.functions.Function0;
import kotlinx.coroutines.flow.StateFlow;
import proto.sdui.components.core.text.TextModel;

public final class SignalAiFilter {
    private static final String TAG = "LiSignalFilter";
    private static final int CLASSIFIER_THREADS = 6;
    private static final int MAX_TEXT_CHARS = 750;
    private static final int MAX_VISITED_NODES = 320;
    private static final int MAX_ASYNC_EMPTY_RETRIES = 3;

    private static final Pattern URN_PATTERN = Pattern.compile(
            "urn:li:(?:activity|ugcPost|share|aggregate):(\\d{10,})",
            Pattern.CASE_INSENSITIVE
    );

    private static final Set<String> UI_NOISE_TOKENS = new HashSet<>(Arrays.asList(
            "like", "comment", "repost", "send", "share", "follow", "+ follow", "following",
            "connect", "more", "...more", "…more", "see more", "show more", "see translation",
            "suka", "komentar", "posting ulang", "kirim", "ikuti", "+ ikuti", "mengikuti",
            "selengkapnya", "lihat terjemahan", "1st", "2nd", "3rd", "3rd+", "•", "·"
    ));

    private static final SignalVerdictCache CACHE = new SignalVerdictCache();
    private static final ExecutorService EXECUTOR = Executors.newFixedThreadPool(CLASSIFIER_THREADS);
    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
    private static final Map<SduiPagedList, Integer> EMPTY_RETRY_COUNTS =
            Collections.synchronizedMap(new WeakHashMap<SduiPagedList, Integer>());

    private static volatile Context appContext;

    private SignalAiFilter() {}

    public static void initContext(Context ctx) {
        if (ctx == null) return;
        Context ac = ctx.getApplicationContext();
        appContext = ac != null ? ac : ctx;
        EXECUTOR.execute(new Runnable() {
            @Override
            public void run() {
                CACHE.ensureInitialized(appContext);
            }
        });
    }

    public static Collection filterCollection(SduiPagedList pagedList, Collection items) {
        if (!SignalConfig.ENABLED || pagedList == null || items == null || items.isEmpty()) {
            return items;
        }
        try {
            if (appContext != null) {
                CACHE.ensureInitialized(appContext);
            }

            FeedContext feedCtx = inspectFeedContext(pagedList);
            if (!feedCtx.isHomeFeed && SignalConfig.HOME_FEED_ONLY) {
                if (feedCtx.isNotifications) {
                    return stripPromotedOnly(items, feedCtx);
                }
                return items;
            }
            if (feedCtx.isExcludedScreen) {
                return items;
            }

            List<Object> rawList = new ArrayList<>(items);
            List<ExtractedItem> extracted = new ArrayList<>(rawList.size());
            LinkedHashMap<String, String> toClassify = new LinkedHashMap<>();

            int adDropped = 0;
            int structuralKept = 0;
            int cacheHitKeep = 0;
            int cacheHitDrop = 0;

            for (Object obj : rawList) {
                if (!(obj instanceof SduiComponentViewData)) {
                    extracted.add(ExtractedItem.keepStructural(obj));
                    structuralKept++;
                    continue;
                }
                SduiComponentViewData comp = (SduiComponentViewData) obj;
                ExtractedItem info = extractComponent(comp);
                if (info.isAdOrClutter) {
                    adDropped++;
                    extracted.add(info);
                    continue;
                }
                if (info.isStructural) {
                    structuralKept++;
                    extracted.add(info);
                    continue;
                }
                SignalVerdictCache.CachedVerdict cached = CACHE.get(info.itemId);
                if (cached != null) {
                    info.cachedVerdict = cached;
                    if (cached.allow) cacheHitKeep++;
                    else cacheHitDrop++;
                } else if (SignalClassifierClient.hasAnyKey() && info.text.length() >= 12) {
                    toClassify.put(info.itemId, info.text);
                } else {
                    info.isStructural = true;
                    structuralKept++;
                }
                extracted.add(info);
            }

            boolean isMainThread = Looper.getMainLooper().getThread() == Thread.currentThread();

            if (!toClassify.isEmpty() && isMainThread) {
                // Never block the UI thread: return immediately-resolved kept items now,
                // classify uncached posts off-thread, then re-insert only allowed posts via addAll().
                List<Object> immediateKept = new ArrayList<>();
                List<ExtractedItem> deferred = new ArrayList<>();
                for (ExtractedItem ei : extracted) {
                    if (ei.isAdOrClutter) continue;
                    if (ei.isStructural) {
                        immediateKept.add(ei.raw);
                    } else if (ei.cachedVerdict != null) {
                        if (ei.cachedVerdict.allow) immediateKept.add(ei.raw);
                    } else {
                        deferred.add(ei);
                    }
                }
                Log.i(TAG, "screen=" + feedCtx.label + " [MAIN async] total=" + rawList.size()
                        + " ads=" + adDropped + " struct=" + structuralKept
                        + " hitKeep=" + cacheHitKeep + " hitHide=" + cacheHitDrop
                        + " async=" + deferred.size());
                scheduleAsyncClassification(pagedList, feedCtx.label, deferred, toClassify, !immediateKept.isEmpty());
                return immediateKept;
            }

            Map<String, SignalClassifierClient.Verdict> freshVerdicts = Collections.emptyMap();
            if (!toClassify.isEmpty()) {
                freshVerdicts = classifyBatchParallel(toClassify);
                CACHE.putBatch(freshVerdicts);
            }

            List<Object> kept = new ArrayList<>(rawList.size());
            int apiKeep = 0;
            int apiDrop = 0;
            for (ExtractedItem ei : extracted) {
                if (ei.isAdOrClutter) continue;
                if (ei.isStructural) {
                    kept.add(ei.raw);
                } else if (ei.cachedVerdict != null) {
                    if (ei.cachedVerdict.allow) kept.add(ei.raw);
                } else {
                    SignalClassifierClient.Verdict v = freshVerdicts.get(ei.itemId);
                    if (v == null || v.allow) {
                        kept.add(ei.raw);
                        apiKeep++;
                    } else {
                        apiDrop++;
                    }
                }
            }

            Log.i(TAG, "screen=" + feedCtx.label + " [BG sync] total=" + rawList.size()
                    + " ads=" + adDropped + " struct=" + structuralKept
                    + " keep=" + (cacheHitKeep + apiKeep) + " hide=" + (cacheHitDrop + apiDrop)
                    + " newApi=" + toClassify.size());
            return kept;
        } catch (Throwable t) {
            Log.e(TAG, "filterCollection failed (fail-open): " + t.getMessage(), t);
            return items;
        }
    }

    private static Collection stripPromotedOnly(Collection items, FeedContext feedCtx) {
        List<Object> out = new ArrayList<>(items.size());
        int dropped = 0;
        for (Object obj : items) {
            if (obj instanceof SduiComponentViewData) {
                ExtractedItem info = extractComponent((SduiComponentViewData) obj);
                if (info.isAdOrClutter) {
                    dropped++;
                    continue;
                }
            }
            out.add(obj);
        }
        if (dropped > 0) {
            Log.i(TAG, "screen=" + feedCtx.label + " stripped " + dropped + " promoted item(s)");
        }
        return out;
    }

    private static void scheduleAsyncClassification(
            final SduiPagedList pagedList,
            final String screenLabel,
            final List<ExtractedItem> deferred,
            final LinkedHashMap<String, String> toClassify,
            final boolean hadImmediateItems
    ) {
        EXECUTOR.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    Map<String, SignalClassifierClient.Verdict> verdicts = classifyBatchParallel(toClassify);
                    CACHE.putBatch(verdicts);

                    final List<Object> allowed = new ArrayList<>();
                    int hidden = 0;
                    for (ExtractedItem ei : deferred) {
                        SignalClassifierClient.Verdict v = verdicts.get(ei.itemId);
                        if (v == null || v.allow) {
                            allowed.add(ei.raw);
                        } else {
                            hidden++;
                        }
                    }

                    Log.i(TAG, "screen=" + screenLabel + " [ASYNC done] classified=" + toClassify.size()
                            + " keep=" + allowed.size() + " hide=" + hidden);

                    MAIN_HANDLER.post(new Runnable() {
                        @Override
                        public void run() {
                            try {
                                if (!allowed.isEmpty()) {
                                    EMPTY_RETRY_COUNTS.put(pagedList, 0);
                                    pagedList.addAll(allowed);
                                } else if (!hadImmediateItems) {
                                    Integer retriesObj = EMPTY_RETRY_COUNTS.get(pagedList);
                                    int retries = retriesObj != null ? retriesObj : 0;
                                    if (retries < MAX_ASYNC_EMPTY_RETRIES) {
                                        EMPTY_RETRY_COUNTS.put(pagedList, retries + 1);
                                        List snap = pagedList.snapshot();
                                        int size = snap != null ? snap.size() : 0;
                                        pagedList.ensurePages(size);
                                    }
                                }
                            } catch (Throwable t) {
                                Log.w(TAG, "Main-thread re-insert failed: " + t.getMessage());
                            }
                        }
                    });
                } catch (Throwable t) {
                    Log.w(TAG, "Async classification error: " + t.getMessage());
                }
            }
        });
    }

    private static Map<String, SignalClassifierClient.Verdict> classifyBatchParallel(LinkedHashMap<String, String> items) {
        Map<String, SignalClassifierClient.Verdict> results = new HashMap<>();
        List<Map.Entry<String, String>> entries = new ArrayList<>(items.entrySet());
        List<Future<Map.Entry<String, SignalClassifierClient.Verdict>>> futures = new ArrayList<>(entries.size());

        for (final Map.Entry<String, String> entry : entries) {
            futures.add(EXECUTOR.submit(new Callable<Map.Entry<String, SignalClassifierClient.Verdict>>() {
                @Override
                public Map.Entry<String, SignalClassifierClient.Verdict> call() {
                    SignalClassifierClient.Verdict v = SignalClassifierClient.classify(entry.getKey(), entry.getValue());
                    return new java.util.AbstractMap.SimpleImmutableEntry<>(entry.getKey(), v);
                }
            }));
        }

        for (int i = 0; i < futures.size(); i++) {
            try {
                Map.Entry<String, SignalClassifierClient.Verdict> res = futures.get(i).get(12, TimeUnit.SECONDS);
                if (res != null && res.getValue() != null) {
                    results.put(res.getKey(), res.getValue());
                }
            } catch (Throwable t) {
                String id = entries.get(i).getKey();
                Log.w(TAG, "Classifier future timeout/error for " + id + ": " + t.getMessage());
                results.put(id, new SignalClassifierClient.Verdict(true, "Timeout", 0, 0, 0, false, "timeout"));
            }
        }
        return results;
    }

    private static FeedContext inspectFeedContext(SduiPagedList list) {
        String screenId = "";
        String pageKey = "";
        String paginationPageKey = list.paginationPageKey != null ? list.paginationPageKey : "";
        String resetPageKey = list.resetPageKey != null ? list.resetPageKey : "";
        String collectionKey = "";

        try {
            TransformContext tc = list.transformContext;
            if (tc != null) {
                ScreenContext sc = tc.getScreenContext();
                if (sc != null) {
                    if (sc.getScreenId() != null) screenId = sc.getScreenId();
                    if (sc.getPageKey() != null) pageKey = sc.getPageKey();
                }
            }
        } catch (Throwable ignored) {
        }

        try {
            if (list.collectionKey != null) {
                if (list.collectionKey.fullyQualifiedString != null) {
                    collectionKey = list.collectionKey.fullyQualifiedString;
                } else if (list.collectionKey.value != null) {
                    collectionKey = list.collectionKey.value;
                }
            }
        } catch (Throwable ignored) {
        }

        String combined = (screenId + " " + pageKey + " " + paginationPageKey + " " + resetPageKey + " " + collectionKey)
                .toLowerCase(Locale.ROOT);

        boolean isNotifications = combined.contains("notification");
        boolean isExcluded = isNotifications
                || combined.contains("comment")
                || combined.contains("job")
                || combined.contains("messaging")
                || combined.contains("mynetwork")
                || combined.contains("profile")
                || combined.contains("search")
                || combined.contains("detail")
                || combined.contains("company")
                || combined.contains("school")
                || combined.contains("group")
                || combined.contains("event")
                || combined.contains("learning")
                || combined.contains("reaction")
                || combined.contains("liker");

        boolean isHome = !isExcluded && (
                combined.contains("mainfeed")
                        || combined.contains("foryoufeed")
                        || combined.contains("followingfeed")
                        || combined.contains("p_flagship3_feed")
                        || combined.contains("main_feed")
                        || "feed".equalsIgnoreCase(pageKey.trim())
                        || screenId.toLowerCase(Locale.ROOT).endsWith(".feed")
        );

        String label = !screenId.isEmpty() ? screenId : (!pageKey.isEmpty() ? pageKey : paginationPageKey);
        if (label.length() > 64) label = label.substring(label.length() - 64);
        return new FeedContext(isHome, isExcluded, isNotifications, label);
    }

    private static ExtractedItem extractComponent(SduiComponentViewData root) {
        final LinkedHashSet<String> textParts = new LinkedHashSet<>();
        final String[] foundUrn = new String[1];
        final boolean[] foundAd = new boolean[1];
        final boolean[] foundStructuralMarker = new boolean[1];
        final int[] visitedCount = new int[1];
        final IdentityHashMap<Object, Boolean> seenNodes = new IdentityHashMap<>();

        inspectProperties(root, foundUrn, foundAd, foundStructuralMarker);

        ComponentVisitor visitor = new ComponentVisitor() {
            @Override
            public void visitAction(List actions) {
                // No-op
            }

            @Override
            public void visitChildren(Function0 children) {
                if (children == null || visitedCount[0] >= MAX_VISITED_NODES) return;
                try {
                    Object res = children.invoke();
                    if (res instanceof Iterable) {
                        for (Object child : (Iterable) res) {
                            visitNode(child, this, seenNodes, visitedCount, foundUrn, foundAd, foundStructuralMarker);
                            if (visitedCount[0] >= MAX_VISITED_NODES) break;
                        }
                    } else if (res instanceof SduiComponentViewData) {
                        visitNode(res, this, seenNodes, visitedCount, foundUrn, foundAd, foundStructuralMarker);
                    }
                } catch (Throwable ignored) {
                }
            }

            @Override
            public void visitDynamicChild(StateFlow childFlow) {
                if (childFlow == null || visitedCount[0] >= MAX_VISITED_NODES) return;
                try {
                    Object child = childFlow.getValue();
                    visitNode(child, this, seenNodes, visitedCount, foundUrn, foundAd, foundStructuralMarker);
                } catch (Throwable ignored) {
                }
            }

            @Override
            public void visitText(TextModelViewData tmvd) {
                extractTextModelViewData(tmvd, textParts, foundAd);
            }
        };

        try {
            seenNodes.put(root, Boolean.TRUE);
            visitedCount[0]++;
            root.accept(visitor);
        } catch (Throwable ignored) {
        }

        // Reflection fallback if ComponentVisitor yielded very little text (e.g. BackFillingColumnViewData)
        if (textParts.size() < 2 && !foundAd[0]) {
            IdentityHashMap<Object, Boolean> reflSeen = new IdentityHashMap<>();
            int[] reflBudget = new int[]{90};
            extractViaReflection(root, 0, reflSeen, reflBudget, textParts, foundUrn, foundAd);
        }

        if (foundAd[0]) {
            return ExtractedItem.ad(root);
        }

        StringBuilder sb = new StringBuilder();
        for (String part : textParts) {
            if (isUiNoiseToken(part)) continue;
            if (sb.length() > 0) sb.append(" | ");
            sb.append(part);
            if (sb.length() >= MAX_TEXT_CHARS) break;
        }
        String cleanText = sb.toString().trim();
        if (cleanText.length() > MAX_TEXT_CHARS) {
            cleanText = cleanText.substring(0, MAX_TEXT_CHARS);
        }

        if (foundStructuralMarker[0] && foundUrn[0] == null) {
            return ExtractedItem.keepStructural(root);
        }
        if (foundUrn[0] == null && cleanText.length() < 28) {
            return ExtractedItem.keepStructural(root);
        }

        String itemId = foundUrn[0] != null ? foundUrn[0] : ("li:h:" + hashText(cleanText));
        return ExtractedItem.post(root, itemId, cleanText);
    }

    private static void visitNode(
            Object node,
            ComponentVisitor visitor,
            IdentityHashMap<Object, Boolean> seen,
            int[] visitedCount,
            String[] foundUrn,
            boolean[] foundAd,
            boolean[] foundStructuralMarker
    ) {
        if (!(node instanceof SduiComponentViewData) || seen.containsKey(node)) return;
        if (visitedCount[0] >= MAX_VISITED_NODES) return;
        seen.put(node, Boolean.TRUE);
        visitedCount[0]++;
        SduiComponentViewData comp = (SduiComponentViewData) node;
        inspectProperties(comp, foundUrn, foundAd, foundStructuralMarker);
        try {
            comp.accept(visitor);
        } catch (Throwable ignored) {
        }
    }

    private static void inspectProperties(
            SduiComponentViewData comp,
            String[] foundUrn,
            boolean[] foundAd,
            boolean[] foundStructuralMarker
    ) {
        try {
            ComponentProperties props = comp.getProperties();
            if (props == null) return;

            checkMetaString(props.semanticKey, foundUrn, foundAd, foundStructuralMarker);
            checkMetaString(props.key, foundUrn, foundAd, foundStructuralMarker);
            checkMetaString(props.serverComponentName, foundUrn, foundAd, foundStructuralMarker);

            ViewNameHierarchyNode node = props.currentViewTrackingNode;
            if (node != null) {
                checkMetaString(node.entityUrn, foundUrn, foundAd, foundStructuralMarker);
                if (node.viewSpec != null) {
                    checkMetaString(node.viewSpec.viewName, foundUrn, foundAd, foundStructuralMarker);
                    checkMetaString(node.viewSpec.controlName, foundUrn, foundAd, foundStructuralMarker);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static void checkMetaString(
            String raw,
            String[] foundUrn,
            boolean[] foundAd,
            boolean[] foundStructuralMarker
    ) {
        if (raw == null || raw.isEmpty()) return;
        if (foundUrn[0] == null) {
            Matcher m = URN_PATTERN.matcher(raw);
            if (m.find()) {
                foundUrn[0] = "li:" + m.group(1);
            }
        }
        String low = raw.toLowerCase(Locale.ROOT);
        if (low.contains("sponsored")
                || low.contains("promoted")
                || low.contains("ad_banner")
                || low.contains("premium_upsell")
                || low.contains("premiumupsell")
                || low.contains("games_entry")
                || low.contains("puzzle_module")) {
            foundAd[0] = true;
        }
        if (low.contains("sharebox")
                || low.contains("share_box")
                || low.contains("composer")
                || low.contains("sort_by")
                || low.contains("end_of_feed")
                || low.contains("loading_spinner")
                || low.contains("skeleton")
                || low.contains("shimmer")) {
            foundStructuralMarker[0] = true;
        }
    }

    private static void extractTextModelViewData(TextModelViewData tmvd, LinkedHashSet<String> textParts, boolean[] foundAd) {
        if (tmvd == null) return;
        try {
            if (tmvd.model != null) {
                String t = tmvd.model.getText();
                recordText(t, textParts, foundAd);
            }
        } catch (Throwable ignored) {
        }
        try {
            if (tmvd.binding != null) {
                Object val = tmvd.binding.getValue();
                if (val instanceof String) {
                    recordText((String) val, textParts, foundAd);
                } else if (val instanceof TextModel) {
                    recordText(((TextModel) val).getText(), textParts, foundAd);
                }
            }
        } catch (Throwable ignored) {
        }
        try {
            if (tmvd.localizedTextData != null) {
                Object val = tmvd.localizedTextData.getValue();
                if (val instanceof String) {
                    recordText((String) val, textParts, foundAd);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static void recordText(String raw, LinkedHashSet<String> textParts, boolean[] foundAd) {
        if (raw == null) return;
        String t = raw.replaceAll("\\s+", " ").trim();
        if (t.isEmpty()) return;

        // Only treat exact short badge labels as ads/clutter (never trigger on organic posts mentioning "I got promoted")
        if (t.length() <= 44) {
            String low = t.toLowerCase(Locale.ROOT);
            if ("promoted".equals(low)
                    || "sponsored".equals(low)
                    || "dipromosikan".equals(low)
                    || "bersponsor".equals(low)
                    || low.startsWith("promoted by ")
                    || low.startsWith("sponsored by ")
                    || low.startsWith("today's puzzles")
                    || low.startsWith("today’s puzzles")
                    || low.startsWith("reactivate premium")
                    || low.startsWith("try premium")) {
                foundAd[0] = true;
                return;
            }
        }
        textParts.add(t);
    }

    private static void extractViaReflection(
            Object obj,
            int depth,
            IdentityHashMap<Object, Boolean> seen,
            int[] budget,
            LinkedHashSet<String> textParts,
            String[] foundUrn,
            boolean[] foundAd
    ) {
        if (obj == null || depth > 5 || budget[0] <= 0 || seen.containsKey(obj)) return;
        seen.put(obj, Boolean.TRUE);
        budget[0]--;

        if (obj instanceof TextModelViewData) {
            extractTextModelViewData((TextModelViewData) obj, textParts, foundAd);
            return;
        }
        if (obj instanceof TextModel) {
            recordText(((TextModel) obj).getText(), textParts, foundAd);
            return;
        }
        if (obj instanceof StateFlow) {
            try {
                extractViaReflection(((StateFlow) obj).getValue(), depth + 1, seen, budget, textParts, foundUrn, foundAd);
            } catch (Throwable ignored) {
            }
            return;
        }
        if (obj instanceof Collection) {
            for (Object item : (Collection) obj) {
                if (budget[0] <= 0) break;
                extractViaReflection(item, depth + 1, seen, budget, textParts, foundUrn, foundAd);
            }
            return;
        }

        Class<?> cls = obj.getClass();
        String name = cls.getName();
        if (!name.startsWith("com.linkedin.sdui.") && !name.startsWith("proto.sdui.")) {
            return;
        }

        for (Field f : cls.getDeclaredFields()) {
            if (budget[0] <= 0) break;
            if (Modifier.isStatic(f.getModifiers())) continue;
            Class<?> ft = f.getType();
            if (ft.isPrimitive()) continue;
            try {
                f.setAccessible(true);
                Object val = f.get(obj);
                if (val == null) continue;
                if (val instanceof String) {
                    String s = (String) val;
                    if (foundUrn[0] == null) {
                        Matcher m = URN_PATTERN.matcher(s);
                        if (m.find()) foundUrn[0] = "li:" + m.group(1);
                    }
                } else {
                    extractViaReflection(val, depth + 1, seen, budget, textParts, foundUrn, foundAd);
                }
            } catch (Throwable ignored) {
            }
        }
    }

    private static boolean isUiNoiseToken(String text) {
        if (text == null || text.isEmpty()) return true;
        String low = text.toLowerCase(Locale.ROOT);
        if (UI_NOISE_TOKENS.contains(low)) return true;
        if (text.length() <= 6 && text.matches("^[0-9.,kKmM+•·\\s]+$")) return true;
        return false;
    }

    private static String hashText(String s) {
        long h = 0xcbf29ce484222325L;
        int len = Math.min(s.length(), 280);
        for (int i = 0; i < len; i++) {
            h ^= s.charAt(i);
            h *= 0x100000001b3L;
        }
        return Long.toHexString(h);
    }

    private static final class FeedContext {
        final boolean isHomeFeed;
        final boolean isExcludedScreen;
        final boolean isNotifications;
        final String label;

        FeedContext(boolean isHomeFeed, boolean isExcludedScreen, boolean isNotifications, String label) {
            this.isHomeFeed = isHomeFeed;
            this.isExcludedScreen = isExcludedScreen;
            this.isNotifications = isNotifications;
            this.label = label;
        }
    }

    private static final class ExtractedItem {
        final Object raw;
        final String itemId;
        final String text;
        final boolean isAdOrClutter;
        boolean isStructural;
        SignalVerdictCache.CachedVerdict cachedVerdict;

        private ExtractedItem(Object raw, String itemId, String text, boolean isAdOrClutter, boolean isStructural) {
            this.raw = raw;
            this.itemId = itemId;
            this.text = text;
            this.isAdOrClutter = isAdOrClutter;
            this.isStructural = isStructural;
        }

        static ExtractedItem ad(Object raw) {
            return new ExtractedItem(raw, null, "", true, false);
        }

        static ExtractedItem keepStructural(Object raw) {
            return new ExtractedItem(raw, null, "", false, true);
        }

        static ExtractedItem post(Object raw, String itemId, String text) {
            return new ExtractedItem(raw, itemId, text, false, false);
        }
    }
}
