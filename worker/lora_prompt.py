"""Keep the registered trigger literal, outside the language model's rewriting step."""

import re


def rewrite_input(text: str, trigger: str) -> str:
    if not trigger:
        return text
    # The editor or an API client may have supplied the standard prefix already.
    lead = rf"^\s*(?:{re.escape(trigger)}\s*[,，]\s*)+"
    return re.sub(lead, "", text) or text


def with_trigger(text: str, trigger: str) -> str:
    if not trigger:
        return text
    if re.search(rf"(?<!\w){re.escape(trigger)}(?!\w)", text):
        return text
    return f"{trigger}, {text}"
