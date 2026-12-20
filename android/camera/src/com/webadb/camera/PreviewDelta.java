package com.webadb.camera;

import java.util.ArrayList;

final class PreviewDelta {
    private static final int TILE = 64;

    static int[] bounds(int[] before, int[] after, int width) {
        return bounds(before, after, width, 0, 0, width, after.length / width);
    }

    private static int[] bounds(int[] before, int[] after, int width, int x0, int y0, int x1, int y1) {
        int left = x1, top = y1, right = x0, bottom = y0;
        for (int y = y0; y < y1; y++) {
            int row = y * width;
            int x = x0;
            while (x < x1 && before[row + x] == after[row + x]) x++;
            if (x == x1) continue;
            left = Math.min(left, x);
            top = Math.min(top, y);
            bottom = y + 1;
            int end = x1;
            while (end > right && before[row + end - 1] == after[row + end - 1]) end--;
            right = Math.max(right, end);
        }
        if (bottom == y0) return null;
        left &= ~15;
        top &= ~15;
        right = Math.min(x1, (right + 15) & ~15);
        bottom = Math.min(y1, (bottom + 15) & ~15);
        return new int[] {left, top, right - left, bottom - top};
    }

    static final class Tiles {
        final ArrayList<int[]> blocks = new ArrayList<>();
        int width, height;
    }

    static Tiles tiles(int[] before, int[] after, int width, int[] box) {
        if (box[2] <= TILE && box[3] <= TILE) return null;
        Tiles tiles = new Tiles();
        int right = box[0] + box[2], bottom = box[1] + box[3];
        for (int y = box[1]; y < bottom; y += TILE) {
            for (int x = box[0]; x < right; x += TILE) {
                int[] block = bounds(before, after, width, x, y,
                        Math.min(x + TILE, right), Math.min(y + TILE, bottom));
                if (block == null) continue;
                tiles.width = Math.max(tiles.width, block[2]);
                tiles.height += (block[3] + 15) & ~15;
                if (tiles.blocks.size() >= 64 || tiles.width * tiles.height * 3 >= box[2] * box[3] * 2)
                    return null;
                tiles.blocks.add(block);
            }
        }
        return tiles;
    }
}
