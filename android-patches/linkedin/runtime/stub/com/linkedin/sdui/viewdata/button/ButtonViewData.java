package com.linkedin.sdui.viewdata.button;

import com.linkedin.sdui.viewdata.ComponentProperties;
import com.linkedin.sdui.viewdata.SduiComponentViewData;
import com.linkedin.sdui.viewdata.accessibility.ComponentVisitor;
import com.linkedin.sdui.viewdata.action.ActionListViewData;
import com.linkedin.sdui.viewdata.text.TextModelViewData;

public final class ButtonViewData implements SduiComponentViewData {
    public TextModelViewData textModelViewData;
    public ActionListViewData actionListViewData;

    @Override
    public ComponentProperties getProperties() { return null; }

    @Override
    public void accept(ComponentVisitor visitor) {}
}
