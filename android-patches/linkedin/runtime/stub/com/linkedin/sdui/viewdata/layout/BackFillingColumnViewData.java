package com.linkedin.sdui.viewdata.layout;

import com.linkedin.sdui.viewdata.ComponentProperties;
import com.linkedin.sdui.viewdata.SduiComponentViewData;
import com.linkedin.sdui.viewdata.accessibility.ComponentVisitor;
import com.linkedin.sdui.viewdata.paging.PagedList;

public final class BackFillingColumnViewData implements SduiComponentViewData {
    public PagedList components;

    @Override
    public ComponentProperties getProperties() { return null; }

    @Override
    public void accept(ComponentVisitor visitor) {}
}
