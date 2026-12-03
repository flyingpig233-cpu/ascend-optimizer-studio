"""Validate and render the UB-only CdistGrad p=2 FP32 program."""

import re

from .evolution import CandidateError

_WS = " \t\r\n"
_BINARY = {"Add", "Sub", "Mul", "Div"}
_CALL = re.compile(r"[ \t\r\n]*(Add|Sub|Mul|Div|Muls|Duplicate|Axpy)[ \t\r\n]*\(([A-Za-z0-9_., \t\r\n-]+)\)[ \t\r\n]*")
_READONLY = {"x1Row", "x2Row"}
_WRITABLE = {"diff", "localGrad", "tmp", "distBroad", "accum"}
_SCALARS = {"gradVal", "distVal", "0.0f", "1.0f", "-1.0f"}
_MAX_CALLS = 12

# All vectors are separate, aligned FP32 regions in the pinned kernel. The only
# view into a chunk is the current x2 row, which cannot be a destination.
_PROLOGUE = """    const float distVal = distChunkBuf.Get<float>().GetValue(j);
    if (distVal == 0.0f) {
        return;
    }
    const float gradVal = gradChunkBuf.Get<float>().GetValue(j);
    const uint32_t count = static_cast<uint32_t>(mAligned_);
    const LocalTensor<float> x1Row = x1RowBuf.Get<float>();
    const LocalTensor<float> x2Row = x2ChunkBuf.Get<float>()[j * mAligned_];
    LocalTensor<float> diff = diffBuf.Get<float>();
    LocalTensor<float> localGrad = localGradBuf.Get<float>();
    LocalTensor<float> tmp = tmpBuf.Get<float>();
    LocalTensor<float> distBroad = distBroadcastBuf.Get<float>();
    LocalTensor<float> accum = accumBuf.Get<float>();
"""


def render_body(program: str) -> str:
    """Return a trusted ComputeForJ body or reject before any native invocation."""
    *calls, trailing = program.split(";", _MAX_CALLS + 1)
    if trailing.strip(_WS) or not 1 <= len(calls) <= _MAX_CALLS:
        raise CandidateError("Restricted CdistGrad program must have 1–12 semicolon-terminated calls")

    initialized = _READONLY | {"accum"}
    statements = []
    for number, call in enumerate(calls, 1):
        match = _CALL.fullmatch(call)
        if match is None:
            raise CandidateError(f"Restricted CdistGrad call {number} is not an allowed vector call")
        op, operands = match.groups()
        args = [token.strip(_WS) for token in operands.split(",")]
        if len(args) != (3 if op == "Duplicate" else 4) or args[-1] != "count":
            raise CandidateError(f"Restricted CdistGrad call {number} has invalid arguments or count")
        dst = args[0]
        if dst not in _WRITABLE or (op == "Axpy" and dst != "accum"):
            raise CandidateError(f"Restricted CdistGrad call {number} has an invalid destination")
        if op in _BINARY:
            sources = args[1:3]
        else:
            if args[-2] not in _SCALARS:
                raise CandidateError(f"Restricted CdistGrad call {number} has an invalid scalar")
            sources = args[1:2] if op != "Duplicate" else ()
        if any(src not in initialized for src in sources):
            raise CandidateError(f"Restricted CdistGrad call {number} reads an undefined vector")
        if op == "Axpy" and args[1] == dst:
            raise CandidateError(f"Restricted CdistGrad call {number}: Axpy source and destination must be disjoint")
        initialized.add(dst)
        statements.append(f"    {op}({', '.join(args)});")
    if dst != "accum":
        raise CandidateError("Restricted CdistGrad program must end by writing accum")
    return _PROLOGUE + "\n".join(statements)
