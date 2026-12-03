//! Framed stdin/stdout protocol for multiple independent Bridge core operations.

use std::io::{self, Read, Write};

use crate::{MAX_INPUT_BYTES, Operation, OperationError};

const HELLO: &[u8] = b"BRIDGE-CORE/1\n";
const MAX_OUTPUT_BYTES: usize = 30 * 1024 * 1024;

#[derive(Default)]
struct Response(Vec<u8>);

impl Write for Response {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() > MAX_OUTPUT_BYTES - self.0.len() {
            return Err(io::Error::other("response exceeds the byte limit"));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn serve(mut input: impl Read, mut output: impl Write) -> Result<(), OperationError> {
    output.write_all(HELLO)?;
    output.flush()?;

    let mut header_tail = [0; 4];
    // EOF between requests is the normal signal that the owner closed its stdin pipe.
    while let Some(opcode) = read_opcode(&mut input)? {
        let operation = Operation::from_opcode(opcode).ok_or("unknown operation")?;
        input.read_exact(&mut header_tail)?;
        let length = u32::from_be_bytes(header_tail) as usize;
        if length > MAX_INPUT_BYTES {
            return Err("input exceeds the byte limit".into());
        }

        let mut payload = vec![0; length];
        input.read_exact(&mut payload)?;
        let mut response = Response::default();
        if operation.write(&payload, &mut response).is_err() {
            // Reserve a zero-length response for operation failures and continue with the
            // next request. Malformed frame boundaries terminate the stream instead.
            response.0.clear();
        }
        output.write_all(&u32::try_from(response.0.len())?.to_be_bytes())?;
        output.write_all(&response.0)?;
        output.flush()?;
    }
    Ok(())
}

fn read_opcode(input: &mut impl Read) -> io::Result<Option<u8>> {
    let mut opcode = [0];
    loop {
        match input.read(&mut opcode) {
            Ok(0) => return Ok(None),
            Ok(_) => return Ok(Some(opcode[0])),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn request(opcode: u8, data: &[u8]) -> Vec<u8> {
        let mut message = vec![opcode];
        message.extend_from_slice(&u32::try_from(data.len()).unwrap().to_be_bytes());
        message.extend_from_slice(data);
        message
    }

    fn parse_responses(mut bytes: &[u8]) -> Vec<Option<Value>> {
        let mut results = Vec::new();
        while !bytes.is_empty() {
            let (prefix, rest) = bytes.split_at(4);
            let len = u32::from_be_bytes(prefix.try_into().unwrap()) as usize;
            let (body, remaining) = rest.split_at(len);
            results.push((len != 0).then(|| serde_json::from_slice(body).unwrap()));
            bytes = remaining;
        }
        results
    }

    #[test]
    fn empty_input_between_requests_ends_cleanly() {
        let mut output = Vec::new();
        serve(&[][..], &mut output).unwrap();
        assert_eq!(output, HELLO);
    }

    #[test]
    fn requests_share_a_stream_and_a_bad_payload_does_not_desynchronize_it() {
        let mut input = request(1, b"invalid json");
        input.extend(request(2, b"diff --git a/a b/a\n@@\n+new\n"));
        input.extend(request(
            3,
            br#"{"command":"git --version","allowlist":["git"],
            "windows":false,"requirePinnedExecutable":false}"#,
        ));
        let mut output = Vec::new();
        serve(input.as_slice(), &mut output).unwrap();
        let results = parse_responses(output.strip_prefix(HELLO).unwrap());
        assert_eq!(results.len(), 3);
        assert!(results[0].is_none());
        assert_eq!(results[1].as_ref().unwrap()["files"][0]["added"], 1);
        assert_eq!(results[2].as_ref().unwrap()["args"][1], "--version");
    }

    #[test]
    fn unknown_oversized_and_truncated_frames_fail_closed() {
        let mut oversize = vec![2];
        oversize.extend_from_slice(&u32::try_from(MAX_INPUT_BYTES + 1).unwrap().to_be_bytes());
        let mut incomplete = request(2, b"input");
        incomplete.pop();
        for input in [&[99][..], &[2, 0, 0][..], &oversize, &incomplete] {
            let mut output = Vec::new();
            assert!(serve(input, &mut output).is_err());
            assert_eq!(output, HELLO);
        }
    }
}
