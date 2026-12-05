package com.linkedin.sdui.viewdata.template;

import com.linkedin.sdui.viewdata.ComponentProperties;
import com.linkedin.sdui.viewdata.SduiComponentViewData;
import com.linkedin.sdui.viewdata.accessibility.ComponentVisitor;

public final class ViewRefViewData implements SduiComponentViewData {
    public SduiComponentViewData templateRoot;

    @Override
    public ComponentProperties getProperties() { return null; }

    @Override
    public void accept(ComponentVisitor visitor) {}
}
