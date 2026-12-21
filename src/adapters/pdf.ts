import {spawnSync} from 'node:child_process';
import {loadContract} from '../contract.ts';
export function extractPdf(bytes: Buffer): {ok:boolean;code:string;text:string} {
  const limits = loadContract().limits;

  if (typeof bytes !== 'object' || !Buffer.isBuffer(bytes)) {
    return {ok:false, code:'INVALID_PDF', text:''};
  }

  if (bytes.length > limits.max_attachment_bytes) {
    return {ok:false, code:'OVERSIZE_ATTACHMENT', text:''};
  }

  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return {ok:false, code:'INVALID_PDF', text:''};
  }

  const result = spawnSync('pdftotext', ['-enc','UTF-8','-nopgbrk','-','-'], {
    input: bytes,
    encoding:'utf8',
    timeout:5000,
    killSignal:'SIGKILL',
    maxBuffer:262144,
    shell:false
  });

  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;

  if (errorCode === 'ENOENT') {
    return {ok:false, code:'PDF_TOOL_UNAVAILABLE', text:''};
  }

  if (errorCode === 'ENOBUFS') {
    return {ok:false, code:'PDF_TEXT_LIMIT', text:''};
  }

  if (errorCode === 'ETIMEDOUT') {
    return {ok:false, code:'PDF_TIMEOUT', text:''};
  }

  if (result.status !== 0) {
    return {ok:false, code:'INVALID_PDF', text:''};
  }

  const trimmedText = result.stdout?.trim() || '';

  if (!trimmedText) {
    return {ok:false, code:'OCR_UNSUPPORTED', text:''};
  }

  return {ok:true, code:'OK', text:trimmedText};
}
