from torch import Tensor
import torch


def baseline(left: Tensor, right: Tensor, _out: Tensor | None) -> Tensor:
    return torch.add(left, right)


def preallocated(left: Tensor, right: Tensor, out: Tensor | None) -> Tensor:
    return torch.add(left, right, out=out)
