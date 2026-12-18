package io.tavya.app.backup;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.file.Files;
import org.junit.Test;

/**
 * The engine is plain Java (java.* only), so the same classes run on the phone,
 * in these JVM tests and against a real local tavya (tests/camera-backup.test.ts
 * compiles them with javac). Android lives in io.tavya.app's glue.
 */
public class PureCoreTest {
    @Test
    public void importsNothingButJava() throws Exception {
        File dir = new File("src/main/java/io/tavya/app/backup");
        if (!dir.exists()) dir = new File("mobile/android/app/src/main/java/io/tavya/app/backup");
        File[] files = dir.listFiles((d, name) -> name.endsWith(".java"));
        assertTrue(files != null && files.length > 5);
        for (File file : files)
            for (String line : Files.readAllLines(file.toPath()))
                if (line.startsWith("import "))
                    assertFalse(file.getName() + ": " + line, !line.startsWith("import java.") && !line.startsWith("import static java."));
    }
}
