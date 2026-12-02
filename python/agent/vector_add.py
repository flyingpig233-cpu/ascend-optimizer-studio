from torch import Tensor
import torch


def baseline(left: Tensor, right: Tensor, _out: Tensor | None) -> Tensor:
    return torch.add(left, right)


def preallocated(left: Tensor, right: Tensor, out: Tensor | None) -> Tensor:
    return torch.add(left, right, out=out)


def aten_add(left: Tensor, right: Tensor, _out: Tensor | None) -> Tensor:
    return torch.ops.aten.add.Tensor(left, right)


def aten_preallocated(left: Tensor, right: Tensor, out: Tensor | None) -> Tensor:
    return torch.ops.aten.add.out(left, right, out=out)
