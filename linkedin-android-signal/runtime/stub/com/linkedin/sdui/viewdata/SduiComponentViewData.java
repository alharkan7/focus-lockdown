package com.linkedin.sdui.viewdata;

import com.linkedin.sdui.viewdata.accessibility.ComponentVisitor;

public interface SduiComponentViewData {
    void accept(ComponentVisitor visitor);
    ComponentProperties getProperties();
}
