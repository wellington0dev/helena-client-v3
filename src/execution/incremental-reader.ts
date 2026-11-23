import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

/**
 * Leitura incremental de stdout/stderr a partir de um offset, em vez de reler o arquivo inteiro a
 * cada 200 ms (o bug P1-3 do C01: chunks cumulativos duplicavam texto na Timeline e cresciam sem
 * limite). O offset é monotonamente crescente por stream; se o arquivo encolher (rotação), a leitura
 * reinicia do zero em vez de devolver conteúdo repetido.
 */
export class IncrementalTextReader {
    private offset = 0;
    private decoder = new StringDecoder("utf8");
    private readonly maxBytesPerRead: number;

    constructor(maxBytesPerRead = 64 * 1024) {
        this.maxBytesPerRead = maxBytesPerRead;
    }

    get currentOffset(): number {
        return this.offset;
    }

    read(filePath: string): { text: string; offset: number } {
        let fd: number | undefined;
        try {
            fd = fs.openSync(filePath, "r");
            const size = fs.fstatSync(fd).size;
            if (size < this.offset) {
                this.offset = 0;
                this.decoder = new StringDecoder("utf8");
            }
            const length = Math.min(this.maxBytesPerRead, size - this.offset);
            if (length <= 0) return { text: "", offset: this.offset };
            const buffer = Buffer.alloc(length);
            const bytes = fs.readSync(fd, buffer, 0, length, this.offset);
            if (bytes <= 0) return { text: "", offset: this.offset };
            this.offset += bytes;
            // `decoder.write` guarda bytes UTF-8 incompletos para a próxima leitura.
            return { text: this.decoder.write(buffer.subarray(0, bytes)), offset: this.offset };
        } catch {
            return { text: "", offset: this.offset };
        } finally {
            if (fd !== undefined) {
                try { fs.closeSync(fd); } catch { /* já fechado */ }
            }
        }
    }

    /** Chamado uma vez, quando o processo terminou e não virão mais bytes. */
    flush(): string {
        const tail = this.decoder.end();
        this.decoder = new StringDecoder("utf8");
        return tail;
    }
}
