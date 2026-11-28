import com.android.tools.smali.dexlib2.AccessFlags;
import com.android.tools.smali.dexlib2.DexFileFactory;
import com.android.tools.smali.dexlib2.Opcode;
import com.android.tools.smali.dexlib2.Opcodes;
import com.android.tools.smali.dexlib2.builder.MutableMethodImplementation;
import com.android.tools.smali.dexlib2.builder.instruction.BuilderInstruction11n;
import com.android.tools.smali.dexlib2.builder.instruction.BuilderInstruction35c;
import com.android.tools.smali.dexlib2.iface.ClassDef;
import com.android.tools.smali.dexlib2.iface.DexFile;
import com.android.tools.smali.dexlib2.iface.Method;
import com.android.tools.smali.dexlib2.iface.MethodImplementation;
import com.android.tools.smali.dexlib2.iface.MultiDexContainer;
import com.android.tools.smali.dexlib2.iface.instruction.FiveRegisterInstruction;
import com.android.tools.smali.dexlib2.iface.instruction.Instruction;
import com.android.tools.smali.dexlib2.iface.instruction.NarrowLiteralInstruction;
import com.android.tools.smali.dexlib2.iface.instruction.OneRegisterInstruction;
import com.android.tools.smali.dexlib2.iface.instruction.ReferenceInstruction;
import com.android.tools.smali.dexlib2.iface.instruction.TwoRegisterInstruction;
import com.android.tools.smali.dexlib2.iface.reference.FieldReference;
import com.android.tools.smali.dexlib2.iface.reference.MethodReference;
import com.android.tools.smali.dexlib2.iface.reference.StringReference;
import com.android.tools.smali.dexlib2.immutable.ImmutableClassDef;
import com.android.tools.smali.dexlib2.immutable.ImmutableDexFile;
import com.android.tools.smali.dexlib2.immutable.ImmutableMethod;
import com.android.tools.smali.dexlib2.immutable.reference.ImmutableMethodReference;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;

/**
 * Post-Piko DEX patcher:
 * 1. Promotes Piko's NewXTimelineFilter static adapter methods from private -> public so SignalAiFilter can call them.
 * 2. Rewrites NewXTimelineSuccess.<init>(timelineType, timelineItems, ...) hook instruction from
 *    NewXTimelineFilter.filterTimelineItems(p2) -> SignalAiFilter.filterTimeline(p1, p2).
 * 3. Appends the compiled SignalAiFilter classesN.dex into the APK cleanly (preserving STORED alignment for native libs/resources).
 */
public final class SignalApkPatcher {
    private static final String PIKO_FILTER_CLASS = "Lapp/morphe/extension/newx/timeline/NewXTimelineFilter;";
    private static final String PIKO_SETTINGS_REGISTRY = "Lapp/morphe/extension/crimera/settings/SettingsRegistry;";
    private static final String SIGNAL_FILTER_CLASS = "Lcom/focus/xsignal/SignalAiFilter;";

    private static final Set<String> PIKO_TOGGLES_DEFAULT_ON = new HashSet<>(Arrays.asList(
            "newx.post_actions_media.disable_video_scrolling",
            "newx.content.hide_who_to_follow",
            "newx.content.hide_discover_more",
            "newx.content.hide_premium_upsell"
    ));

    private static final Set<String> METHODS_TO_EXPOSE = new HashSet<>(Arrays.asList(
            "isTimelineModuleItem",
            "isTimelinePost",
            "isTimelineModule",
            "getModuleItem",
            "isModuleItemDispensable",
            "copyModuleItem",
            "getModuleInnerContent",
            "getModuleHeader",
            "getModuleFooter",
            "getModuleDisplayType",
            "getModuleSortIndex",
            "getModuleEntryId",
            "getModuleClientEventInfo",
            "copyModule",
            "getPostId",
            "getPostEntryId",
            "getPostText",
            "getPostAuthorScreenName",
            "isVerticalConversation",
            "getVerticalConversationPostIds",
            "copyVerticalConversation",
            "immutableList"
    ));

    public static void main(String[] args) throws Exception {
        if (args.length != 3) {
            System.err.println("Usage: SignalApkPatcher <piko-base.apk> <signal-classes.dex> <output-unsigned.apk>");
            System.exit(2);
        }

        File inputApk = new File(args[0]);
        File signalDex = new File(args[1]);
        File outputApk = new File(args[2]);

        MultiDexContainer<? extends DexFile> container = DexFileFactory.loadDexContainer(inputApk, Opcodes.getDefault());
        Map<String, byte[]> modifiedDexFiles = new HashMap<>();

        int exposedCount = 0;
        int hookedCount = 0;
        int defaultsFlipped = 0;
        int autoAdvancePatched = 0;
        int maxDexIndex = 1;

        for (String entryName : container.getDexEntryNames()) {
            maxDexIndex = Math.max(maxDexIndex, parseDexIndex(entryName));
            DexFile dex = container.getEntry(entryName).getDexFile();

            boolean dexModified = false;
            List<ClassDef> updatedClasses = new ArrayList<>();

            for (ClassDef cls : dex.getClasses()) {
                if (PIKO_FILTER_CLASS.equals(cls.getType())) {
                    List<Method> newMethods = new ArrayList<>();
                    for (Method m : cls.getMethods()) {
                        if (METHODS_TO_EXPOSE.contains(m.getName()) && AccessFlags.PRIVATE.isSet(m.getAccessFlags())) {
                            int newFlags = (m.getAccessFlags() & ~AccessFlags.PRIVATE.getValue()) | AccessFlags.PUBLIC.getValue();
                            newMethods.add(new ImmutableMethod(
                                    m.getDefiningClass(),
                                    m.getName(),
                                    m.getParameters(),
                                    m.getReturnType(),
                                    newFlags,
                                    m.getAnnotations(),
                                    m.getHiddenApiRestrictions(),
                                    m.getImplementation()
                            ));
                            exposedCount++;
                            dexModified = true;
                        } else {
                            newMethods.add(m);
                        }
                    }
                    updatedClasses.add(new ImmutableClassDef(
                            cls.getType(),
                            cls.getAccessFlags(),
                            cls.getSuperclass(),
                            cls.getInterfaces(),
                            cls.getSourceFile(),
                            cls.getAnnotations(),
                            cls.getFields(),
                            newMethods
                    ));
                } else if (isTimelineSuccessClass(cls)) {
                    List<Method> newMethods = new ArrayList<>();
                    for (Method m : cls.getMethods()) {
                        Method hooked = maybeHookSuccessCtor(m);
                        if (hooked != null) {
                            newMethods.add(hooked);
                            hookedCount++;
                            dexModified = true;
                            System.out.println("Hooked " + cls.getType() + "->" + m.getName() + m.getParameterTypes() + " in " + entryName);
                        } else {
                            newMethods.add(m);
                        }
                    }
                    updatedClasses.add(new ImmutableClassDef(
                            cls.getType(),
                            cls.getAccessFlags(),
                            cls.getSuperclass(),
                            cls.getInterfaces(),
                            cls.getSourceFile(),
                            cls.getAnnotations(),
                            cls.getFields(),
                            newMethods
                    ));
                } else if (PIKO_SETTINGS_REGISTRY.equals(cls.getType())) {
                    List<Method> newMethods = new ArrayList<>();
                    for (Method m : cls.getMethods()) {
                        if ("load".equals(m.getName())) {
                            int[] flippedRef = new int[1];
                            Method updated = enableDefaultPikoToggles(m, flippedRef);
                            if (flippedRef[0] > 0) {
                                defaultsFlipped += flippedRef[0];
                                dexModified = true;
                                newMethods.add(updated);
                            } else {
                                newMethods.add(m);
                            }
                        } else {
                            newMethods.add(m);
                        }
                    }
                    updatedClasses.add(new ImmutableClassDef(
                            cls.getType(),
                            cls.getAccessFlags(),
                            cls.getSuperclass(),
                            cls.getInterfaces(),
                            cls.getSourceFile(),
                            cls.getAnnotations(),
                            cls.getFields(),
                            newMethods
                    ));
                } else if (isPersistentVideoSettingsClass(cls)) {
                    List<Method> newMethods = new ArrayList<>();
                    for (Method m : cls.getMethods()) {
                        Method patched = maybeDisableVideoAutoAdvance(m);
                        if (patched != null) {
                            newMethods.add(patched);
                            autoAdvancePatched++;
                            dexModified = true;
                            System.out.println("Disabled isAutoAdvanceEnabled in " + cls.getType() + "->" + m.getName() + " (" + entryName + ")");
                        } else {
                            newMethods.add(m);
                        }
                    }
                    updatedClasses.add(new ImmutableClassDef(
                            cls.getType(),
                            cls.getAccessFlags(),
                            cls.getSuperclass(),
                            cls.getInterfaces(),
                            cls.getSourceFile(),
                            cls.getAnnotations(),
                            cls.getFields(),
                            newMethods
                    ));
                } else {
                    updatedClasses.add(cls);
                }
            }

            if (dexModified) {
                File tmpDex = File.createTempFile("patched-", ".dex");
                try {
                    DexFileFactory.writeDexFile(tmpDex.getAbsolutePath(), new ImmutableDexFile(dex.getOpcodes(), updatedClasses));
                    modifiedDexFiles.put(entryName, readFileBytes(tmpDex));
                } finally {
                    tmpDex.delete();
                }
            }
        }

        if (exposedCount < 15) {
            throw new IllegalStateException("Expected >=15 exposed methods on NewXTimelineFilter, got " + exposedCount);
        }
        if (hookedCount != 1) {
            throw new IllegalStateException("Expected exactly 1 hooked NewXTimelineSuccess.<init>, got " + hookedCount);
        }
        if (defaultsFlipped < 1) {
            throw new IllegalStateException("Expected >=1 Piko toggle defaults enabled, got " + defaultsFlipped);
        }
        if (autoAdvancePatched != 1) {
            throw new IllegalStateException("Expected exactly 1 PersistentVideoSettings.<init> patched, got " + autoAdvancePatched);
        }

        String appendedDexName = "classes" + (maxDexIndex + 1) + ".dex";
        byte[] signalDexBytes = readFileBytes(signalDex);

        System.out.println("Exposed " + exposedCount + " NewXTimelineFilter helper methods.");
        System.out.println("Enabled default-ON for " + defaultsFlipped + " Piko toggles (video scroll lock + clutter).");
        System.out.println("Appending " + appendedDexName + " (" + signalDexBytes.length + " bytes).");

        repackApk(inputApk, outputApk, modifiedDexFiles, appendedDexName, signalDexBytes);
        System.out.println("Wrote unsigned patched APK: " + outputApk.getAbsolutePath());
    }

    private static boolean isTimelineSuccessClass(ClassDef cls) {
        if (!cls.getType().startsWith("Lcom/x/urt/")) return false;
        for (Method m : cls.getMethods()) {
            MethodImplementation impl = m.getImplementation();
            if (impl == null) continue;
            for (Instruction ins : impl.getInstructions()) {
                if (ins instanceof ReferenceInstruction ri && ri.getReference() instanceof StringReference sr) {
                    if (sr.getString().contains("Success(timelineType=")) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    private static Method maybeHookSuccessCtor(Method m) {
        if (!"<init>".equals(m.getName()) || m.getParameterTypes().size() != 5) return null;
        MethodImplementation impl = m.getImplementation();
        if (impl == null) return null;

        int regCount = impl.getRegisterCount();
        // Non-static 5-object/boolean params (all 1-register wide) => p0 = regCount-6, p1 = regCount-5, p2 = regCount-4
        int p1 = regCount - 5;
        int p2 = regCount - 4;

        MutableMethodImplementation mutable = new MutableMethodImplementation(impl);
        List<Instruction> insList = new ArrayList<>();
        for (Instruction ins : impl.getInstructions()) insList.add(ins);

        for (int i = 0; i < insList.size(); i++) {
            Instruction ins = insList.get(i);
            if (ins.getOpcode() == Opcode.INVOKE_STATIC && ins instanceof ReferenceInstruction ri && ri.getReference() instanceof MethodReference mr) {
                if (PIKO_FILTER_CLASS.equals(mr.getDefiningClass()) && "filterTimelineItems".equals(mr.getName())) {
                    ImmutableMethodReference newTarget = new ImmutableMethodReference(
                            SIGNAL_FILTER_CLASS,
                            "filterTimeline",
                            Arrays.asList("Ljava/lang/Object;", "Ljava/lang/Object;"),
                            "Ljava/lang/Object;"
                    );
                    mutable.replaceInstruction(i, new BuilderInstruction35c(
                            Opcode.INVOKE_STATIC,
                            2,
                            p1,
                            p2,
                            0,
                            0,
                            0,
                            newTarget
                    ));
                    return new ImmutableMethod(
                            m.getDefiningClass(),
                            m.getName(),
                            m.getParameters(),
                            m.getReturnType(),
                            m.getAccessFlags(),
                            m.getAnnotations(),
                            m.getHiddenApiRestrictions(),
                            mutable
                    );
                }
            }
        }
        return null;
    }

    private static Method enableDefaultPikoToggles(Method m, int[] flippedRef) {
        MethodImplementation impl = m.getImplementation();
        if (impl == null) return m;

        MutableMethodImplementation mutable = new MutableMethodImplementation(impl);
        List<Instruction> insList = new ArrayList<>();
        for (Instruction ins : impl.getInstructions()) insList.add(ins);

        int flipped = 0;
        for (int i = 0; i + 3 < insList.size(); i++) {
            Instruction sIns = insList.get(i);
            Instruction callIns = insList.get(i + 3);
            if (!(sIns instanceof ReferenceInstruction ri && ri.getReference() instanceof StringReference sr)) continue;
            String key = sr.getString();
            if (!PIKO_TOGGLES_DEFAULT_ON.contains(key)) continue;

            if (callIns.getOpcode() == Opcode.INVOKE_STATIC
                    && callIns instanceof FiveRegisterInstruction fcall
                    && callIns instanceof ReferenceInstruction cri
                    && cri.getReference() instanceof MethodReference mr
                    && PIKO_SETTINGS_REGISTRY.equals(mr.getDefiningClass())
                    && "configureToggle".equals(mr.getName())) {
                int defaultReg = fcall.getRegisterD();
                Instruction defIns = insList.get(i + 1);
                if (defIns.getOpcode() == Opcode.CONST_4
                        && defIns instanceof OneRegisterInstruction or
                        && defIns instanceof NarrowLiteralInstruction nli
                        && or.getRegisterA() == defaultReg
                        && nli.getNarrowLiteral() == 0) {
                    mutable.replaceInstruction(i + 1, new BuilderInstruction11n(Opcode.CONST_4, defaultReg, 1));
                    flipped++;
                    System.out.println("Set Piko default ON for " + key);
                }
            }
        }
        flippedRef[0] = flipped;
        if (flipped == 0) return m;
        return new ImmutableMethod(
                m.getDefiningClass(),
                m.getName(),
                m.getParameters(),
                m.getReturnType(),
                m.getAccessFlags(),
                m.getAnnotations(),
                m.getHiddenApiRestrictions(),
                mutable
        );
    }

    private static boolean isPersistentVideoSettingsClass(ClassDef cls) {
        if (!cls.getType().startsWith("Lcom/x/media/playback/settings/")) return false;
        for (Method m : cls.getMethods()) {
            if (!"toString".equals(m.getName())) continue;
            MethodImplementation impl = m.getImplementation();
            if (impl == null) continue;
            boolean hasClassStr = false;
            boolean hasAutoAdvStr = false;
            for (Instruction ins : impl.getInstructions()) {
                if (ins instanceof ReferenceInstruction ri && ri.getReference() instanceof StringReference sr) {
                    String s = sr.getString();
                    if (s.contains("PersistentVideoSettings(")) hasClassStr = true;
                    if (s.contains("isAutoAdvanceEnabled=")) hasAutoAdvStr = true;
                }
            }
            if (hasClassStr && hasAutoAdvStr) return true;
        }
        return false;
    }

    private static Method maybeDisableVideoAutoAdvance(Method m) {
        if (!"<init>".equals(m.getName()) || m.getParameterTypes().size() != 7) return null;
        if (!"Z".equals(m.getParameterTypes().get(2).toString())) return null;
        MethodImplementation impl = m.getImplementation();
        if (impl == null) return null;

        MutableMethodImplementation mutable = new MutableMethodImplementation(impl);
        List<Instruction> insList = new ArrayList<>();
        for (Instruction ins : impl.getInstructions()) insList.add(ins);

        // Parameter index 2 (3rd boolean -> field c) is isAutoAdvanceEnabled
        int boolPutSeen = 0;
        for (int i = 0; i < insList.size(); i++) {
            Instruction ins = insList.get(i);
            if (ins.getOpcode() == Opcode.IPUT_BOOLEAN
                    && ins instanceof TwoRegisterInstruction tr
                    && ins instanceof ReferenceInstruction ri
                    && ri.getReference() instanceof FieldReference) {
                boolPutSeen++;
                if (boolPutSeen == 3) {
                    int valReg = tr.getRegisterA();
                    mutable.addInstruction(i, new BuilderInstruction11n(Opcode.CONST_4, valReg, 0));
                    return new ImmutableMethod(
                            m.getDefiningClass(),
                            m.getName(),
                            m.getParameters(),
                            m.getReturnType(),
                            m.getAccessFlags(),
                            m.getAnnotations(),
                            m.getHiddenApiRestrictions(),
                            mutable
                    );
                }
            }
        }
        return null;
    }

    private static int parseDexIndex(String entryName) {
        if ("classes.dex".equals(entryName)) return 1;
        if (entryName.startsWith("classes") && entryName.endsWith(".dex")) {
            try {
                return Integer.parseInt(entryName.substring(7, entryName.length() - 4));
            } catch (NumberFormatException ignored) {
            }
        }
        return 1;
    }

    private static void repackApk(
            File inputApk,
            File outputApk,
            Map<String, byte[]> replacements,
            String extraEntryName,
            byte[] extraBytes
    ) throws IOException {
        try (ZipFile zip = new ZipFile(inputApk);
             ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(outputApk))) {
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                String name = entry.getName();
                // Strip any old JAR signature entries so apksigner signs cleanly
                if (name.startsWith("META-INF/") && (name.endsWith(".SF") || name.endsWith(".RSA") || name.endsWith(".DSA") || name.endsWith(".EC") || name.equals("META-INF/MANIFEST.MF"))) {
                    continue;
                }

                byte[] data = replacements.containsKey(name)
                        ? replacements.get(name)
                        : readStreamBytes(zip.getInputStream(entry));
                writeZipEntry(zos, name, data, entry.getMethod());
            }
            writeZipEntry(zos, extraEntryName, extraBytes, ZipEntry.STORED);
        }
    }

    private static void writeZipEntry(ZipOutputStream zos, String name, byte[] data, int method) throws IOException {
        ZipEntry out = new ZipEntry(name);
        if (method == ZipEntry.STORED) {
            out.setMethod(ZipEntry.STORED);
            out.setSize(data.length);
            out.setCompressedSize(data.length);
            CRC32 crc = new CRC32();
            crc.update(data);
            out.setCrc(crc.getValue());
        } else {
            out.setMethod(ZipEntry.DEFLATED);
        }
        zos.putNextEntry(out);
        zos.write(data);
        zos.closeEntry();
    }

    private static byte[] readFileBytes(File f) throws IOException {
        try (InputStream is = new FileInputStream(f)) {
            return readStreamBytes(is);
        }
    }

    private static byte[] readStreamBytes(InputStream is) throws IOException {
        try (InputStream in = is; ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) >= 0) {
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        }
    }
}
