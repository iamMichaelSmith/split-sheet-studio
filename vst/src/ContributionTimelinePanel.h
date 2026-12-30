#pragma once

#include <juce_gui_basics/juce_gui_basics.h>
#include <functional>
#include <memory>
#include <vector>
#include "ContributionTimeline.h"

struct ContributionTimelinePalette
{
    juce::Colour panel;
    juce::Colour section;
    juce::Colour field;
    juce::Colour fieldOutline;
    juce::Colour accent;
    juce::Colour primaryText;
    juce::Colour secondaryText;
    juce::Colour placeholder;
    juce::Colour fieldText;
};

class ContributionTimelinePanel final : public juce::Component,
                                        private juce::Button::Listener
{
public:
    ContributionTimelinePanel();
    ~ContributionTimelinePanel() override = default;

    void paint(juce::Graphics& g) override;
    void resized() override;

    void applyPalette(const ContributionTimelinePalette& nextPalette);
    void syncFromStore(const ContributionTimelineStore& store);
    void setContributorChoices(const juce::StringArray& names);
    void setSuggestedMarkTime(const juce::String& timeText);
    void clearEditors();
    void cancelEdit();

    std::function<juce::String()> onRequestMarkTime;
    std::function<void(ContributionTimelineEntry)> onAddEntry;
    std::function<void(int, ContributionTimelineEntry)> onUpdateEntry;
    std::function<void(int)> onRemoveEntry;

private:
    struct RowControls
    {
        std::unique_ptr<juce::Label> timeLabel;
        std::unique_ptr<juce::Label> contributorLabel;
        std::unique_ptr<juce::Label> descriptionLabel;
        std::unique_ptr<juce::TextButton> editButton;
        std::unique_ptr<juce::TextButton> removeButton;
        int entryIndex = -1;
    };

    void buttonClicked(juce::Button* button) override;
    void rebuildRows(const std::vector<ContributionTimelineEntry>& entries);
    void styleEditor(juce::TextEditor& editor, const juce::String& placeholder, bool multiLine = false);
    void styleLabel(juce::Label& label);
    void styleCombo(juce::ComboBox& combo);
    void beginEdit(int index);
    void commitEditors();

    ContributionTimelinePalette palette;
    juce::Label titleLabel;
    juce::Label disclaimerLabel;
    juce::Label emptyLabel;
    juce::Label playheadLabel;
    juce::Label timeFieldLabel;
    juce::Label contributorFieldLabel;
    juce::Label descriptionFieldLabel;
    juce::TextEditor timeEditor;
    juce::ComboBox contributorCombo;
    juce::TextEditor descriptionEditor;
    juce::TextButton markNowButton { "Mark now" };
    juce::TextButton saveButton { "Add note" };
    juce::TextButton cancelEditButton { "Cancel edit" };
    juce::Viewport listViewport;
    std::unique_ptr<juce::Component> listCanvas;
    std::vector<std::unique_ptr<RowControls>> rows;
    int editingIndex = -1;
};
