import com.android.tools.smali.dexlib2.DexFileFactory;
import com.android.tools.smali.dexlib2.Opcode;
import com.android.tools.smali.dexlib2.Opcodes;
import com.android.tools.smali.dexlib2.builder.Label;
import com.android.tools.smali.dexlib2.builder.MutableMethodImplementation;
import com.android.tools.smali.dexlib2.builder.instruction.BuilderInstruction10x;
import com.android.tools.smali.dexlib2.builder.instruction.BuilderInstruction11x;
import com.android.tools.smali.dexlib2.builder.instruction.BuilderInstruction21t;
import com.android.tools.smali.dexlib2.builder.instruction.BuilderInstruction35c;
import com.android.tools.smali.dexlib2.iface.ClassDef;
import com.android.tools.smali.dexlib2.iface.DexFile;
import com.android.tools.smali.dexlib2.iface.Method;
import com.android.tools.smali.dexlib2.iface.MethodImplementation;
import com.android.tools.smali.dexlib2.iface.MultiDexContainer;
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
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;

/**
 * LinkedIn Android SDUI DEX patcher:
 * 1. Hooks BaseApplication.attachBaseContext(Context) to pass Application Context to SignalAiFilter.initContext(Context).
 * 2. Hooks SduiPagedList.addAll(Collection) at instruction 0 to filter feed items via SignalAiFilter.filterCollection(this, items).
 * 3. Appends the compiled SignalAiFilter classesN.dex into base.apk while preserving STORED entries and stripping old signatures.
 */
public final class LinkedInApkPatcher {
    private static final String BASE_APP_CLASS = "Lcom/linkedin/android/infra/app/BaseApplication;";
    private static final String SDUI_PAGED_LIST_CLASS = "Lcom/linkedin/android/infra/sdui/viewmodel/SduiPagedList;";
    private static final String SIGNAL_FILTER_CLASS = "Lcom/focus/lisignal/SignalAiFilter;";

    public static void main(String[] args) throws Exception {
        if (args.length != 3) {
            System.err.println("Usage: LinkedInApkPatcher <stock-base.apk> <signal-classes.dex> <output-unsigned.apk>");
            System.exit(2);
        }

        File inputApk = new File(args[0]);
        File signalDex = new File(args[1]);
        File outputApk = new File(args[2]);

        MultiDexContainer<? extends DexFile> container = DexFileFactory.loadDexContainer(inputApk, Opcodes.getDefault());
        Map<String, byte[]> modifiedDexFiles = new HashMap<>();

        int appHooked = 0;
        int pagedListHooked = 0;
        int pagedListAddItemHooked = 0;
        int maxDexIndex = 1;
        List<ClassDef> relocatedClasses = new ArrayList<>();
        Opcodes targetOpcodes = Opcodes.getDefault();

        for (String entryName : container.getDexEntryNames()) {
            maxDexIndex = Math.max(maxDexIndex, parseDexIndex(entryName));
            DexFile dex = container.getEntry(entryName).getDexFile();

            boolean dexModified = false;
            List<ClassDef> updatedClasses = new ArrayList<>();

            for (ClassDef cls : dex.getClasses()) {
                if (BASE_APP_CLASS.equals(cls.getType())) {
                    List<Method> newMethods = new ArrayList<>();
                    for (Method m : cls.getMethods()) {
                        Method hooked = maybeHookAttachBaseContext(m);
                        if (hooked != null) {
                            newMethods.add(hooked);
                            appHooked++;
                            dexModified = true;
                            System.out.println("Hooked " + cls.getType() + "->attachBaseContext (relocated from " + entryName + ")");
                        } else {
                            newMethods.add(m);
                        }
                    }
                    targetOpcodes = dex.getOpcodes();
                    relocatedClasses.add(copyClassWithMethods(cls, newMethods));
                } else if (SDUI_PAGED_LIST_CLASS.equals(cls.getType())) {
                    List<Method> newMethods = new ArrayList<>();
                    for (Method m : cls.getMethods()) {
                        Method hooked = maybeHookAddAll(m);
                        if (hooked != null) {
                            newMethods.add(hooked);
                            pagedListHooked++;
                            dexModified = true;
                            System.out.println("Hooked " + cls.getType() + "->addAll(Collection) (relocated from " + entryName + ")");
                        } else {
                            Method hookedAddItem = maybeHookAddItem(m);
                            if (hookedAddItem != null) {
                                newMethods.add(hookedAddItem);
                                pagedListAddItemHooked++;
                                dexModified = true;
                                System.out.println("Hooked " + cls.getType() + "->addItem(int, SduiComponentViewData, boolean) (relocated from " + entryName + ")");
                            } else {
                                newMethods.add(m);
                            }
                        }
                    }
                    targetOpcodes = dex.getOpcodes();
                    relocatedClasses.add(copyClassWithMethods(cls, newMethods));
                } else {
                    updatedClasses.add(cls);
                }
            }

            if (dexModified) {
                File tmpDex = File.createTempFile("li-patched-", ".dex");
                try {
                    DexFileFactory.writeDexFile(tmpDex.getAbsolutePath(), new ImmutableDexFile(dex.getOpcodes(), updatedClasses));
                    modifiedDexFiles.put(entryName, readFileBytes(tmpDex));
                } finally {
                    tmpDex.delete();
                }
            }
        }

        if (appHooked != 1) {
            throw new IllegalStateException("Expected exactly 1 hooked BaseApplication.attachBaseContext, got " + appHooked);
        }
        if (pagedListHooked != 1) {
            throw new IllegalStateException("Expected exactly 1 hooked SduiPagedList.addAll(Collection), got " + pagedListHooked);
        }
        if (pagedListAddItemHooked != 1) {
            throw new IllegalStateException("Expected exactly 1 hooked SduiPagedList.addItem(int, SduiComponentViewData, boolean), got " + pagedListAddItemHooked);
        }

        // Merge compiled SignalAiFilter DEX classes + relocated hooked classes into classes(N+1).dex
        DexFile signalDexFile = DexFileFactory.loadDexFile(signalDex, targetOpcodes);
        List<ClassDef> mergedExtraClasses = new ArrayList<>(relocatedClasses);
        mergedExtraClasses.addAll(signalDexFile.getClasses());

        String appendedDexName = "classes" + (maxDexIndex + 1) + ".dex";
        byte[] mergedDexBytes;
        File tmpExtraDex = File.createTempFile("li-extra-", ".dex");
        try {
            DexFileFactory.writeDexFile(tmpExtraDex.getAbsolutePath(), new ImmutableDexFile(targetOpcodes, mergedExtraClasses));
            mergedDexBytes = readFileBytes(tmpExtraDex);
        } finally {
            tmpExtraDex.delete();
        }
        System.out.println("Appending " + appendedDexName + " (" + mergedDexBytes.length + " bytes, " + mergedExtraClasses.size() + " classes).");

        repackApk(inputApk, outputApk, modifiedDexFiles, appendedDexName, mergedDexBytes);
        System.out.println("Wrote unsigned patched APK: " + outputApk.getAbsolutePath());
    }

    private static ClassDef copyClassWithMethods(ClassDef cls, List<Method> methods) {
        return new ImmutableClassDef(
                cls.getType(),
                cls.getAccessFlags(),
                cls.getSuperclass(),
                cls.getInterfaces(),
                cls.getSourceFile(),
                cls.getAnnotations(),
                cls.getFields(),
                methods
        );
    }

    private static Method maybeHookAttachBaseContext(Method m) {
        if (!"attachBaseContext".equals(m.getName()) || m.getParameterTypes().size() != 1) return null;
        if (!"Landroid/content/Context;".equals(m.getParameterTypes().get(0))) return null;
        MethodImplementation impl = m.getImplementation();
        if (impl == null) return null;

        int regCount = impl.getRegisterCount();
        int p1 = regCount - 1; // Context param
        if (p1 > 15) {
            throw new IllegalStateException("Unexpected high register p1=" + p1 + " in attachBaseContext");
        }

        MutableMethodImplementation mutable = new MutableMethodImplementation(impl);
        ImmutableMethodReference initCtxRef = new ImmutableMethodReference(
                SIGNAL_FILTER_CLASS,
                "initContext",
                Collections.singletonList("Landroid/content/Context;"),
                "V"
        );
        // Insert right after invoke-super (index 0)
        mutable.addInstruction(1, new BuilderInstruction35c(
                Opcode.INVOKE_STATIC,
                1,
                p1,
                0,
                0,
                0,
                0,
                initCtxRef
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

    private static Method maybeHookAddAll(Method m) {
        if (!"addAll".equals(m.getName()) || m.getParameterTypes().size() != 1) return null;
        if (!"Ljava/util/Collection;".equals(m.getParameterTypes().get(0))) return null;
        MethodImplementation impl = m.getImplementation();
        if (impl == null) return null;

        int regCount = impl.getRegisterCount();
        int p0 = regCount - 2; // this (SduiPagedList)
        int p1 = regCount - 1; // Collection items
        if (p0 > 15 || p1 > 15) {
            throw new IllegalStateException("Unexpected high registers p0=" + p0 + ", p1=" + p1 + " in SduiPagedList.addAll");
        }

        MutableMethodImplementation mutable = new MutableMethodImplementation(impl);
        ImmutableMethodReference filterRef = new ImmutableMethodReference(
                SIGNAL_FILTER_CLASS,
                "filterCollection",
                Arrays.asList(SDUI_PAGED_LIST_CLASS, "Ljava/util/Collection;"),
                "Ljava/util/Collection;"
        );

        mutable.addInstruction(0, new BuilderInstruction35c(
                Opcode.INVOKE_STATIC,
                2,
                p0,
                p1,
                0,
                0,
                0,
                filterRef
        ));
        mutable.addInstruction(1, new BuilderInstruction11x(Opcode.MOVE_RESULT_OBJECT, p1));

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

    private static Method maybeHookAddItem(Method m) {
        if (!"addItem".equals(m.getName()) || m.getParameterTypes().size() != 3) return null;
        if (!"I".equals(m.getParameterTypes().get(0))
                || !"Lcom/linkedin/sdui/viewdata/SduiComponentViewData;".equals(m.getParameterTypes().get(1))
                || !"Z".equals(m.getParameterTypes().get(2))) {
            return null;
        }
        MethodImplementation impl = m.getImplementation();
        if (impl == null) return null;

        int regCount = impl.getRegisterCount();
        int p0 = regCount - 4; // this (SduiPagedList)
        int p1 = regCount - 3; // int index
        int p2 = regCount - 2; // SduiComponentViewData item
        int p3 = regCount - 1; // boolean flag
        if (p0 < 1 || p3 > 15) {
            throw new IllegalStateException("Unexpected registers in SduiPagedList.addItem: regCount=" + regCount);
        }

        MutableMethodImplementation mutable = new MutableMethodImplementation(impl);
        ImmutableMethodReference allowRef = new ImmutableMethodReference(
                SIGNAL_FILTER_CLASS,
                "shouldAllowAddItem",
                Arrays.asList(SDUI_PAGED_LIST_CLASS, "I", "Lcom/linkedin/sdui/viewdata/SduiComponentViewData;", "Z"),
                "Z"
        );

        // Insert prologue first, then place label on original instruction 0, then insert branch.
        mutable.addInstruction(0, new BuilderInstruction35c(
                Opcode.INVOKE_STATIC,
                4,
                p0,
                p1,
                p2,
                p3,
                0,
                allowRef
        ));
        mutable.addInstruction(1, new BuilderInstruction11x(Opcode.MOVE_RESULT, 0));
        mutable.addInstruction(2, new BuilderInstruction10x(Opcode.RETURN_VOID));
        Label allowLabel = mutable.newLabelForIndex(3);
        mutable.addInstruction(2, new BuilderInstruction21t(Opcode.IF_NEZ, 0, allowLabel));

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
                if (name.startsWith("META-INF/")
                        && (name.endsWith(".SF") || name.endsWith(".RSA") || name.endsWith(".DSA")
                        || name.endsWith(".EC") || name.equals("META-INF/MANIFEST.MF"))) {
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
