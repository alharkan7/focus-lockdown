package com.linkedin.sdui.viewdata;

import com.linkedin.android.litrackingcompose.ui.ViewNameHierarchyNode;
import com.linkedin.sdui.viewdata.accessibility.AccessibilityViewData;
import java.util.Map;

public final class ComponentProperties {
    public String key;
    public String semanticKey;
    public String serverComponentName;
    public ViewNameHierarchyNode currentViewTrackingNode;
    public ViewNameHierarchyNode parentViewTrackingNode;
    public AccessibilityViewData accessibility;
    public Map debugIdentifiers;
}
