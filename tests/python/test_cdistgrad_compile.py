import pytest

from agent.cdistgrad_compile import _replace_body, split_compute_for_j
from agent.worker import WorkerError


_PREFIX = """// Pinned header
template <typename T>
__aicore__ inline void CdistGradP2<T>::ComputeForJ(int64_t j)
{
"""
_BODY = """    if (j == 0) {
        return;
    }
    ComputeForRow(j);"""
_SUFFIX = """
}

template <typename T>
__aicore__ inline void CdistGradP2<T>::ProcessTask(int64_t taskIdx)
{
    ComputeForJ(taskIdx);
}
"""


def test_replaces_the_pinned_method_without_touching_other_source():
    pinned = _PREFIX + _BODY + _SUFFIX
    assert _replace_body(*split_compute_for_j(pinned), "    ComputeForRow(j);") == (
        _PREFIX + "    ComputeForRow(j);" + _SUFFIX
    )
    with pytest.raises(WorkerError, match="unchanged ComputeForJ"):
        _replace_body(*split_compute_for_j(pinned), _BODY)


def test_refuses_to_guess_the_source_location():
    with pytest.raises(WorkerError, match="no supported ComputeForJ body"):
        split_compute_for_j(_PREFIX + _BODY)


def test_oversized_snapshot_is_rejected_before_publication():
    with pytest.raises(WorkerError, match="evidence size limit"):
        _replace_body(*split_compute_for_j(_PREFIX + _BODY + _SUFFIX), "// " + "λ" * (48 * 1024))
