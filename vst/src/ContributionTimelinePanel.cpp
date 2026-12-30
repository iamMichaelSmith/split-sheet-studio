#include "ContributionTimelinePanel.h"

namespace
{
    class TimelineListCanvas final : public juce::Component
    {
    public:
        void paint(juce::Graphics& g) override
        {
            g.fillAll(juce::Colours::transparentBlack);
        }
    };

    constexpr int rowHeight = 64;
    constexpr int rowGap = 8;
}

ContributionTimelinePanel::ContributionTimelinePanel()
{
    titleLabel.setText("Contribution Timeline", juce::dontSendNotification);
    titleLabel.setFont(juce::FontOptions(16.0f, juce::Font::bold));
    addAndMakeVisible(titleLabel);

    disclaimerLabel.setText("Record only - never sets ownership percentages.", juce::dontSendNotification);
    disclaimerLabel.setFont(juce::FontOptions(12.0f));
    addAndMakeVisible(disclaimerLabel);

    playheadLabel.setText("Playhead: —", juce::dontSendNotification);
    playheadLabel.setFont(juce::FontOptions(13.0f));
    addAndMakeVisible(playheadLabel);

    emptyLabel.setText("One click to mark the playhead. Pick a contributor, describe the moment, then edit anytime.", juce::dontSendNotification);
    emptyLabel.setFont(juce::FontOptions(12.5f));
    addAndMakeVisible(emptyLabel);

    timeFieldLabel.setText("Session time", juce::dontSendNotification);
    contributorFieldLabel.setText("Contributor", juce::dontSendNotification);
    descriptionFieldLabel.setText("Contribution", juce::dontSendNotification);
    addAndMakeVisible(timeFieldLabel);
    addAndMakeVisible(contributorFieldLabel);
    addAndMakeVisible(descriptionFieldLabel);

    contributorCombo.setEditableText(true);
    contributorCombo.setTextWhenNothingSelected("Artist / Producer");
    addAndMakeVisible(contributorCombo);

    addAndMakeVisible(timeEditor);
    addAndMakeVisible(descriptionEditor);
    addAndMakeVisible(markNowButton);
    addAndMakeVisible(saveButton);
    addAndMakeVisible(cancelEditButton);
    markNowButton.addListener(this);
    saveButton.addListener(this);
    cancelEditButton.addListener(this);
    cancelEditButton.setVisible(false);

    listCanvas = std::make_unique<TimelineListCanvas>();
    listViewport.setViewedComponent(listCanvas.get(), false);
    listViewport.setScrollBarsShown(true, false);
    addAndMakeVisible(listViewport);

    styleEditor(timeEditor, "00:45");
    styleEditor(descriptionEditor, "Chorus melody", true);
}

void ContributionTimelinePanel::paint(juce::Graphics& g)
{
    auto bounds = getLocalBounds().toFloat().reduced(0.5f);
    g.setColour(palette.section.withAlpha(0.35f));
    g.fillRoundedRectangle(bounds, 12.0f);
    g.setColour(palette.fieldOutline.withAlpha(0.65f));
    g.drawRoundedRectangle(bounds, 12.0f, 1.2f);
}

void ContributionTimelinePanel::resized()
{
    const auto compact = getHeight() < 520;
    const auto activeRowHeight = compact ? 52 : rowHeight;
    const auto fieldHeight = compact ? 34 : 54;
    const auto descriptionMultiline = !compact;
    descriptionEditor.setMultiLine(descriptionMultiline, true);
    descriptionEditor.setReturnKeyStartsNewLine(descriptionMultiline);

    auto area = getLocalBounds().reduced(compact ? 10 : 14);
    titleLabel.setBounds(area.removeFromTop(compact ? 20 : 22));
    area.removeFromTop(compact ? 2 : 4);
    disclaimerLabel.setBounds(area.removeFromTop(compact ? 16 : 18));
    area.removeFromTop(compact ? 6 : 8);

    auto markRow = area.removeFromTop(32);
    markNowButton.setBounds(markRow.removeFromLeft(120));
    markRow.removeFromLeft(12);
    playheadLabel.setBounds(markRow);

    area.removeFromTop(compact ? 8 : 12);
    auto labels = area.removeFromTop(18);
    const auto gap = 8;
    const auto timeWidth = juce::jmax(88, labels.getWidth() / 5);
    const auto contributorWidth = juce::jmax(130, labels.getWidth() / 3);
    timeFieldLabel.setBounds(labels.removeFromLeft(timeWidth));
    labels.removeFromLeft(gap);
    contributorFieldLabel.setBounds(labels.removeFromLeft(contributorWidth));
    labels.removeFromLeft(gap);
    descriptionFieldLabel.setBounds(labels);

    area.removeFromTop(4);
    auto fields = area.removeFromTop(fieldHeight);
    timeEditor.setBounds(fields.removeFromLeft(timeWidth).withHeight(34).withY(fields.getY() + (fieldHeight - 34) / 2));
    fields.removeFromLeft(gap);
    contributorCombo.setBounds(fields.removeFromLeft(contributorWidth).withHeight(34).withY(fields.getY() + (fieldHeight - 34) / 2));
    fields.removeFromLeft(gap);
    if (!descriptionMultiline)
        descriptionEditor.setBounds(fields.withHeight(34).withY(fields.getY() + (fieldHeight - 34) / 2));
    else
        descriptionEditor.setBounds(fields);

    area.removeFromTop(compact ? 8 : 10);
    auto actions = area.removeFromTop(32);
    saveButton.setBounds(actions.removeFromLeft(120));
    actions.removeFromLeft(8);
    cancelEditButton.setBounds(actions.removeFromLeft(110));

    area.removeFromTop(compact ? 8 : 12);
    if (emptyLabel.isVisible())
    {
        emptyLabel.setBounds(area.removeFromTop(20));
        area.removeFromTop(6);
    }
    listViewport.setBounds(area);

    const auto canvasWidth = juce::jmax(1, listViewport.getWidth() - 14);
    int y = 4;
    for (auto& row : rows)
    {
        auto card = juce::Rectangle<int>(0, y, canvasWidth, activeRowHeight);
        auto inner = card.reduced(8, compact ? 4 : 8);
        row->timeLabel->setBounds(inner.removeFromLeft(78));
        inner.removeFromLeft(8);
        auto buttons = inner.removeFromRight(148);
        const auto buttonY = inner.getY() + juce::jmax(0, (inner.getHeight() - 28) / 2);
        row->editButton->setBounds(buttons.removeFromLeft(68).withHeight(28).withY(buttonY));
        buttons.removeFromLeft(8);
        row->removeButton->setBounds(buttons.removeFromLeft(72).withHeight(28).withY(buttonY));
        inner.removeFromRight(8);
        auto textArea = inner;
        row->contributorLabel->setBounds(textArea.removeFromTop(compact ? 18 : 20));
        row->descriptionLabel->setBounds(textArea);
        y += card.getHeight() + (compact ? 6 : rowGap);
    }
    listCanvas->setSize(canvasWidth, juce::jmax(y + 4, listViewport.getHeight()));
}

void ContributionTimelinePanel::applyPalette(const ContributionTimelinePalette& nextPalette)
{
    palette = nextPalette;
    styleLabel(titleLabel);
    styleLabel(disclaimerLabel);
    styleLabel(emptyLabel);
    styleLabel(playheadLabel);
    styleLabel(timeFieldLabel);
    styleLabel(contributorFieldLabel);
    styleLabel(descriptionFieldLabel);
    disclaimerLabel.setColour(juce::Label::textColourId, palette.secondaryText);
    emptyLabel.setColour(juce::Label::textColourId, palette.secondaryText);
    playheadLabel.setColour(juce::Label::textColourId, palette.secondaryText);

    styleEditor(timeEditor, "00:45");
    styleEditor(descriptionEditor, "Chorus melody", true);
    styleCombo(contributorCombo);

    markNowButton.setColour(juce::TextButton::buttonColourId, palette.accent);
    markNowButton.setColour(juce::TextButton::textColourOffId, juce::Colours::black);
    markNowButton.setColour(juce::TextButton::textColourOnId, juce::Colours::black);
    saveButton.setColour(juce::TextButton::buttonColourId, palette.accent);
    saveButton.setColour(juce::TextButton::textColourOffId, juce::Colours::black);
    saveButton.setColour(juce::TextButton::textColourOnId, juce::Colours::black);
    cancelEditButton.setColour(juce::TextButton::buttonColourId, palette.field);
    cancelEditButton.setColour(juce::TextButton::textColourOffId, palette.primaryText);

    for (auto& row : rows)
    {
        styleLabel(*row->timeLabel);
        styleLabel(*row->contributorLabel);
        styleLabel(*row->descriptionLabel);
        row->descriptionLabel->setColour(juce::Label::textColourId, palette.secondaryText);
        row->editButton->setColour(juce::TextButton::buttonColourId, palette.field);
        row->editButton->setColour(juce::TextButton::textColourOffId, palette.primaryText);
        row->removeButton->setColour(juce::TextButton::buttonColourId, palette.field);
        row->removeButton->setColour(juce::TextButton::textColourOffId, palette.primaryText);
    }

    repaint();
}

void ContributionTimelinePanel::syncFromStore(const ContributionTimelineStore& store)
{
    rebuildRows(store.getEntries());
}

void ContributionTimelinePanel::setContributorChoices(const juce::StringArray& names)
{
    const auto previous = contributorCombo.getText();
    contributorCombo.clear(juce::dontSendNotification);
    int itemId = 1;
    for (const auto& name : names)
    {
        const auto trimmed = name.trim();
        if (trimmed.isEmpty())
            continue;
        contributorCombo.addItem(trimmed, itemId++);
    }
    if (previous.isNotEmpty())
        contributorCombo.setText(previous, juce::dontSendNotification);
}

void ContributionTimelinePanel::setSuggestedMarkTime(const juce::String& timeText)
{
    playheadLabel.setText("Playhead: " + (timeText.isNotEmpty() ? timeText : juce::String("—")),
                          juce::dontSendNotification);
    if (editingIndex < 0 && timeEditor.getText().trim().isEmpty())
        timeEditor.setText(timeText, juce::dontSendNotification);
}

void ContributionTimelinePanel::clearEditors()
{
    timeEditor.clear();
    contributorCombo.setText({}, juce::dontSendNotification);
    descriptionEditor.clear();
    editingIndex = -1;
    saveButton.setButtonText("Add note");
    cancelEditButton.setVisible(false);
}

void ContributionTimelinePanel::cancelEdit()
{
    clearEditors();
}

void ContributionTimelinePanel::beginEdit(int index)
{
    if (!juce::isPositiveAndBelow(index, static_cast<int>(rows.size())))
        return;

    editingIndex = index;
    const auto& row = rows[static_cast<size_t>(index)];
    timeEditor.setText(row->timeLabel->getText(), juce::dontSendNotification);
    contributorCombo.setText(row->contributorLabel->getText(), juce::dontSendNotification);
    descriptionEditor.setText(row->descriptionLabel->getText(), juce::dontSendNotification);
    saveButton.setButtonText("Save note");
    cancelEditButton.setVisible(true);
    resized();
}

void ContributionTimelinePanel::commitEditors()
{
    ContributionTimelineEntry entry;
    entry.sessionTime = timeEditor.getText();
    entry.contributor = contributorCombo.getText();
    entry.description = descriptionEditor.getText();

    if (editingIndex >= 0)
    {
        if (onUpdateEntry)
            onUpdateEntry(editingIndex, std::move(entry));
    }
    else if (onAddEntry)
    {
        onAddEntry(std::move(entry));
    }

    clearEditors();
}

void ContributionTimelinePanel::buttonClicked(juce::Button* button)
{
    if (button == &markNowButton)
    {
        juce::String markTime;
        if (onRequestMarkTime)
            markTime = onRequestMarkTime();
        if (markTime.isNotEmpty())
            timeEditor.setText(markTime, juce::dontSendNotification);
        playheadLabel.setText("Playhead: " + (markTime.isNotEmpty() ? markTime : juce::String("—")),
                              juce::dontSendNotification);
        return;
    }

    if (button == &saveButton)
    {
        commitEditors();
        return;
    }

    if (button == &cancelEditButton)
    {
        cancelEdit();
        return;
    }

    for (auto& row : rows)
    {
        if (button == row->editButton.get())
        {
            beginEdit(row->entryIndex);
            return;
        }
        if (button == row->removeButton.get() && onRemoveEntry)
        {
            if (editingIndex == row->entryIndex)
                cancelEdit();
            onRemoveEntry(row->entryIndex);
            return;
        }
    }
}

void ContributionTimelinePanel::rebuildRows(const std::vector<ContributionTimelineEntry>& entries)
{
    for (auto& row : rows)
    {
        listCanvas->removeChildComponent(row->timeLabel.get());
        listCanvas->removeChildComponent(row->contributorLabel.get());
        listCanvas->removeChildComponent(row->descriptionLabel.get());
        listCanvas->removeChildComponent(row->editButton.get());
        listCanvas->removeChildComponent(row->removeButton.get());
    }
    rows.clear();

    emptyLabel.setVisible(entries.empty());
    if (editingIndex >= static_cast<int>(entries.size()))
        cancelEdit();

    for (int index = 0; index < static_cast<int>(entries.size()); ++index)
    {
        const auto& entry = entries[static_cast<size_t>(index)];
        auto row = std::make_unique<RowControls>();
        row->entryIndex = index;
        row->timeLabel = std::make_unique<juce::Label>();
        row->contributorLabel = std::make_unique<juce::Label>();
        row->descriptionLabel = std::make_unique<juce::Label>();
        row->editButton = std::make_unique<juce::TextButton>("Edit");
        row->removeButton = std::make_unique<juce::TextButton>("Remove");

        row->timeLabel->setText(entry.sessionTime, juce::dontSendNotification);
        row->timeLabel->setFont(juce::FontOptions(14.0f, juce::Font::bold));
        row->contributorLabel->setText(entry.contributor, juce::dontSendNotification);
        row->contributorLabel->setFont(juce::FontOptions(13.5f, juce::Font::bold));
        row->descriptionLabel->setText(entry.description, juce::dontSendNotification);
        row->descriptionLabel->setFont(juce::FontOptions(12.5f));

        styleLabel(*row->timeLabel);
        styleLabel(*row->contributorLabel);
        styleLabel(*row->descriptionLabel);
        row->descriptionLabel->setColour(juce::Label::textColourId, palette.secondaryText);

        row->editButton->setColour(juce::TextButton::buttonColourId, palette.field);
        row->editButton->setColour(juce::TextButton::textColourOffId, palette.primaryText);
        row->removeButton->setColour(juce::TextButton::buttonColourId, palette.field);
        row->removeButton->setColour(juce::TextButton::textColourOffId, palette.primaryText);
        row->editButton->addListener(this);
        row->removeButton->addListener(this);

        listCanvas->addAndMakeVisible(*row->timeLabel);
        listCanvas->addAndMakeVisible(*row->contributorLabel);
        listCanvas->addAndMakeVisible(*row->descriptionLabel);
        listCanvas->addAndMakeVisible(*row->editButton);
        listCanvas->addAndMakeVisible(*row->removeButton);
        rows.push_back(std::move(row));
    }

    resized();
    repaint();
}

void ContributionTimelinePanel::styleEditor(juce::TextEditor& editor, const juce::String& placeholder, bool multiLine)
{
    editor.setMultiLine(multiLine, true);
    editor.setReturnKeyStartsNewLine(multiLine);
    editor.setTextToShowWhenEmpty(placeholder, palette.placeholder);
    editor.setColour(juce::TextEditor::backgroundColourId, palette.field);
    editor.setColour(juce::TextEditor::outlineColourId, palette.fieldOutline);
    editor.setColour(juce::TextEditor::focusedOutlineColourId, palette.accent);
    editor.setColour(juce::TextEditor::textColourId, palette.fieldText);
    editor.setColour(juce::TextEditor::highlightedTextColourId, palette.fieldText);
    editor.setIndents(10, multiLine ? 8 : 8);
}

void ContributionTimelinePanel::styleCombo(juce::ComboBox& combo)
{
    combo.setColour(juce::ComboBox::backgroundColourId, palette.field);
    combo.setColour(juce::ComboBox::outlineColourId, palette.fieldOutline);
    combo.setColour(juce::ComboBox::textColourId, palette.fieldText);
    combo.setColour(juce::ComboBox::arrowColourId, palette.accent);
}

void ContributionTimelinePanel::styleLabel(juce::Label& label)
{
    label.setColour(juce::Label::textColourId, palette.primaryText);
    label.setJustificationType(juce::Justification::centredLeft);
}
