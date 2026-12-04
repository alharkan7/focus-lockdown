package com.linkedin.android.infra.sdui.viewmodel;

import com.linkedin.android.infra.sdui.state.StateKey;
import com.linkedin.android.litrackingcompose.ui.ViewNameHierarchyNode;
import com.linkedin.sdui.TransformContext;
import java.util.Collection;
import java.util.List;

public final class SduiPagedList {
    public TransformContext transformContext;
    public String paginationPageKey;
    public String resetPageKey;
    public StateKey collectionKey;
    public ViewNameHierarchyNode parentTrackingInfo;

    public boolean addAll(Collection items) { return false; }
    public void ensurePages(int position) {}
    public List snapshot() { return null; }
}
