import pytest
from pydantic import ValidationError

from contracts.runtime import ModelBinding


@pytest.mark.parametrize("value", ["sk-live-token", "Bearer abc", "api_key=abc"])
def test_model_binding_rejects_secret_material_in_credential_ref(value: str) -> None:
    with pytest.raises(ValidationError, match="credential_ref"):
        ModelBinding(
            provider="openai",
            model="gpt-5.6-sol",
            credential_ref=value,
        )
