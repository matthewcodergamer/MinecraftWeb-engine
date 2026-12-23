package net.minecraft.client.renderer.texture;

import com.mojang.blaze3d.platform.NativeImage;

/**
 * {@code MipmapGenerator.alphaTestCoverage}: the share of 4x4 bilinear samples between neighbouring
 * pixels whose alpha passes the cutout test. It runs up to six times per mip level of every cutout
 * texture while the block atlas is built. Nearly all neighbours are fully opaque or fully empty, and
 * a sample never lies outside the range of its four pixels, so only edges need the 16 samples.
 */
public final class AlphaCoverage {
    /** More than the rounding error of one bilinear sample of values in 0..1. */
    private static final float MARGIN = 1.0E-5F;

    private AlphaCoverage() {
    }

    public static float alphaTestCoverage(NativeImage image, float alphaRef, float alphaScale) {
        int width = image.getWidth();
        int height = image.getHeight();
        // One scaled alpha per possible value instead of two divisions and a clamp per read.
        float[] scaled = new float[256];
        for (int i = 0; i < 256; i++) {
            scaled[i] = Math.clamp(i / 255.0F * alphaScale, 0.0F, 1.0F);
        }
        float[] upper = new float[width];
        float[] lower = new float[width];
        if (height > 0) {
            row(image, 0, width, scaled, lower);
        }
        float above = alphaRef + MARGIN;
        float below = alphaRef - MARGIN;
        float coverage = 0.0F;
        for (int y = 0; y < height - 1; y++) {
            float[] swap = upper;
            upper = lower;
            lower = swap;
            row(image, y + 1, width, scaled, lower);
            for (int x = 0; x < width - 1; x++) {
                float alpha00 = upper[x];
                float alpha10 = upper[x + 1];
                float alpha01 = lower[x];
                float alpha11 = lower[x + 1];
                if (alpha00 > above && alpha10 > above && alpha01 > above && alpha11 > above) {
                    coverage += 1.0F;
                } else if (!(alpha00 < below && alpha10 < below && alpha01 < below && alpha11 < below)) {
                    coverage += samples(alpha00, alpha10, alpha01, alpha11, alphaRef);
                }
            }
        }
        return coverage / ((width - 1) * (height - 1));
    }

    private static void row(NativeImage image, int y, int width, float[] scaled, float[] out) {
        for (int x = 0; x < width; x++) {
            out[x] = scaled[image.getPixel(x, y) >>> 24];
        }
    }

    private static float samples(float alpha00, float alpha10, float alpha01, float alpha11, float alphaRef) {
        float covered = 0.0F;
        for (int subY = 0; subY < 4; subY++) {
            float fy = (subY + 0.5F) / 4.0F;
            for (int subX = 0; subX < 4; subX++) {
                float fx = (subX + 0.5F) / 4.0F;
                float alpha = alpha00 * (1.0F - fx) * (1.0F - fy) + alpha10 * fx * (1.0F - fy)
                        + alpha01 * (1.0F - fx) * fy + alpha11 * fx * fy;
                if (alpha > alphaRef) {
                    covered++;
                }
            }
        }
        return covered / 16.0F;
    }
}
