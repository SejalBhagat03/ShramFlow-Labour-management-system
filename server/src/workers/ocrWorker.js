const { parentPort, workerData } = require('worker_threads');
const path = require('path');
const sharp = require('sharp');
const Tesseract = require('tesseract.js');
const { performance } = require('perf_hooks');

const LANG_PATH = path.resolve(__dirname, '../..');
const MAX_RESIZED_HEIGHT = 4000;

/**
 * Worker thread executing image enhancement and Tesseract OCR.
 */
async function processWorkerOcr() {
    try {
        const { imageBuffer, langs = 'eng+hin' } = workerData;

        if (!imageBuffer) {
            throw new Error('Worker was triggered without an imageBuffer');
        }

        const buffer = Buffer.from(imageBuffer);
        const preprocessingStart = performance.now();

        const sharpInstance = sharp(buffer);
        sharpInstance.rotate();

        const originalMetadata = await sharpInstance.metadata();
        let width = originalMetadata.width || 0;
        let height = originalMetadata.height || 0;
        let hasResized = false;

        // Adaptive scaling with bounded maximum height to avoid memory spikes on tall images
        if (width > 0 && width < 1600) {
            sharpInstance.resize({
                width: 2000,
                height: MAX_RESIZED_HEIGHT,
                fit: 'inside',
                withoutEnlargement: false
            });
            hasResized = true;

            const scaleFactor = Math.min(2000 / width, height > 0 ? MAX_RESIZED_HEIGHT / height : Infinity);
            width = Math.round(width * scaleFactor);
            height = Math.round(height * scaleFactor);
        }

        const processedBuffer = await sharpInstance
            .greyscale()
            .normalise()
            .sharpen({ sigma: 1.5, m1: 1.0, m2: 2.0 })
            .median(1)
            .threshold(132)
            .toBuffer();

        const preprocessingDuration = Math.round(performance.now() - preprocessingStart);
        const ocrStart = performance.now();

        const { data } = await Tesseract.recognize(
            processedBuffer,
            langs,
            {
                langPath: LANG_PATH,
                gzip: false
            }
        );

        const ocrDuration = Math.round(performance.now() - ocrStart);
        const totalWorkerDuration = Math.round(performance.now() - preprocessingStart);

        parentPort.postMessage({
            success: true,
            text: data.text || '',
            confidence: Math.round(data.confidence || 0),
            metadata: {
                width,
                height,
                preprocessingDuration,
                ocrDuration,
                totalWorkerDuration,
                hasResized,
                binarized: true,
                autoRotated: true,
                noiseCleaned: true
            }
        });

    } catch (error) {
        console.error('[ocrWorker] Execution failed:', error.message);
        parentPort.postMessage({
            success: false,
            error: error.message || 'Worker thread failed execution'
        });
    }
}

processWorkerOcr();
