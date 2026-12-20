package com.webadb.camera;

final class PreviewDelta {
    static int[] bounds(int[] before, int[] after, int width) {
        int height = after.length / width;
        int left = width, top = height, right = 0, bottom = 0;
        for (int y = 0; y < height; y++) {
            int row = y * width;
            int x = 0;
            while (x < width && before[row + x] == after[row + x]) x++;
            if (x == width) continue;
            left = Math.min(left, x);
            top = Math.min(top, y);
            bottom = y + 1;
            int end = width;
            while (end > right && before[row + end - 1] == after[row + end - 1]) end--;
            right = Math.max(right, end);
        }
        if (bottom == 0) return null;
        left &= ~15;
        top &= ~15;
        right = Math.min(width, (right + 15) & ~15);
        bottom = Math.min(height, (bottom + 15) & ~15);
        return new int[] {left, top, right - left, bottom - top};
    }
}
