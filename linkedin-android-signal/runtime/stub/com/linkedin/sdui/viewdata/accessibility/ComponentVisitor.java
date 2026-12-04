package com.linkedin.sdui.viewdata.accessibility;

import com.linkedin.sdui.viewdata.text.TextModelViewData;
import java.util.List;
import kotlin.jvm.functions.Function0;
import kotlinx.coroutines.flow.StateFlow;

public interface ComponentVisitor {
    void visitAction(List actions);
    void visitChildren(Function0 children);
    void visitDynamicChild(StateFlow child);
    void visitText(TextModelViewData text);
}
