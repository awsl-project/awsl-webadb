package com.webadb.phone;

/** Audio diagnostics retain counters and scalar levels only, never speech samples. */
final class AudioCounters {
    long receivedFrames, receivedNonSilent, writtenFrames, writtenNonSilent, queueDrops;
    double receivedEnergy, writtenEnergy;
    long receivedSamples, writtenSamples;

    static double energy(byte[] pcm) {
        double sum = 0;
        for (int i = 0; i < pcm.length; i += 2) {
            int v = (short) ((pcm[i] & 255) | (pcm[i + 1] << 8));
            sum += (double) v * v;
        }
        return sum;
    }

    synchronized void received(byte[] pcm) {
        double sum = energy(pcm);
        receivedFrames++;
        if (sum / 320 > 1024) receivedNonSilent++;
        receivedEnergy += sum;
        receivedSamples += 320;
    }

    synchronized void written(byte[] pcm) {
        double sum = energy(pcm);
        writtenFrames++;
        if (sum / 320 > 1024) writtenNonSilent++;
        writtenEnergy += sum;
        writtenSamples += 320;
    }

    synchronized void dropped() {
        queueDrops++;
    }

    synchronized double[] snapshot() {
        double[] values = {
            receivedFrames,
            receivedNonSilent,
            writtenFrames,
            writtenNonSilent,
            queueDrops,
            receivedSamples == 0 ? 0 : Math.sqrt(receivedEnergy / receivedSamples) / 32768,
            writtenSamples == 0 ? 0 : Math.sqrt(writtenEnergy / writtenSamples) / 32768
        };
        receivedEnergy = 0;
        writtenEnergy = 0;
        receivedSamples = 0;
        writtenSamples = 0;
        return values;
    }
}
