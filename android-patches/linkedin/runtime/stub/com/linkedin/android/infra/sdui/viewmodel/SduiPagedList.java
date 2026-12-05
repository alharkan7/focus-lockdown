package com.linkedin.android.infra.sdui.viewmodel;

import com.linkedin.android.infra.sdui.state.StateKey;
import com.linkedin.android.litrackingcompose.ui.ViewNameHierarchyNode;
import com.linkedin.sdui.TransformContext;
import com.linkedin.sdui.viewdata.SduiComponentViewData;
import com.linkedin.sdui.viewdata.paging.PagedList;
import java.util.Collection;
import java.util.List;

public final class SduiPagedList extends PagedList {
    public TransformContext transformContext;
    public String paginationPageKey;
    public String resetPageKey;
    public StateKey collectionKey;
    public ViewNameHierarchyNode parentTrackingInfo;

    public boolean addAll(Collection items) { return false; }
    public void addItem(int index, SduiComponentViewData item, boolean z) {}
    public void ensurePages(int position) {}
    public List snapshot() { return null; }
}
