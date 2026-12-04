package com.linkedin.sdui.viewdata.text;

import kotlinx.coroutines.flow.StateFlow;
import proto.sdui.components.core.text.TextModel;

public final class TextModelViewData {
    public TextModel model;
    public StateFlow binding;
    public StateFlow localizedTextData;
}
