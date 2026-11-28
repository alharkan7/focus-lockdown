package app.morphe.extension.newx.timeline;

import java.util.List;

/**
 * Compile-only stub matching Piko's NewXTimelineFilter adapter methods.
 * SignalApkPatcher promotes the private static helper methods to public static in the patched DEX.
 */
public final class NewXTimelineFilter {
    public static Object filterTimelineItems(Object timelineItems) { return timelineItems; }
    public static boolean isTimelineModuleItem(Object value) { return false; }
    public static boolean isTimelinePost(Object value) { return false; }
    public static boolean isTimelineModule(Object value) { return false; }
    public static Object getModuleItem(Object wrapper) { return null; }
    public static boolean isModuleItemDispensable(Object wrapper) { return false; }
    public static Object copyModuleItem(Object wrapper, Object item, boolean dispensable) { return wrapper; }
    public static List<?> getModuleInnerContent(Object module) { return null; }
    public static Object getModuleHeader(Object module) { return null; }
    public static Object getModuleFooter(Object module) { return null; }
    public static Object getModuleDisplayType(Object module) { return null; }
    public static long getModuleSortIndex(Object module) { return 0L; }
    public static String getModuleEntryId(Object module) { return null; }
    public static Object getModuleClientEventInfo(Object module) { return null; }
    public static Object copyModule(
            Object module,
            List<?> children,
            Object header,
            Object footer,
            Object displayType,
            long sortIndex,
            String entryId,
            Object clientEventInfo
    ) { return module; }
    public static Object getPostId(Object post) { return null; }
    public static String getPostEntryId(Object post) { return null; }
    public static String getPostText(Object post) { return null; }
    public static String getPostAuthorScreenName(Object post) { return null; }
    public static boolean isVerticalConversation(Object displayType) { return false; }
    public static List<?> getVerticalConversationPostIds(Object displayType) { return null; }
    public static Object copyVerticalConversation(Object displayType, List<?> postIds) { return displayType; }
    public static Object immutableList(List<Object> filtered) { return filtered; }
}
